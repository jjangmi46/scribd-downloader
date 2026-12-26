"""Export the recommendations shown on Scribd document pages to CSV."""

import argparse
from contextlib import closing
import csv
from pathlib import Path
import sqlite3
import sys
import time

from selenium import webdriver
from selenium.common.exceptions import TimeoutException, WebDriverException
from selenium.webdriver.support.ui import WebDriverWait

from scribd_search import (
    RATE_LIMIT_EXIT,
    SearchRateLimitError,
    browser_rate_limited,
    chrome_options,
    scribd_document_link,
    write_csv,
)


FIELDS = ("source_title", "source_url", "rank", "recommended_title", "recommended_url")
SCHEMA = """
CREATE TABLE IF NOT EXISTS sources (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    url TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS recommendations (
    source_id TEXT NOT NULL REFERENCES sources(id),
    document_id TEXT NOT NULL,
    rank INTEGER NOT NULL,
    title TEXT NOT NULL,
    url TEXT NOT NULL,
    PRIMARY KEY (source_id, document_id)
);
CREATE TABLE IF NOT EXISTS deferred_sources (
    id TEXT PRIMARY KEY,
    attempts INTEGER NOT NULL
);
"""


def read_sources(inputs, output):
    sources = {}
    for item in inputs:
        files = sorted(item.glob("*.csv")) if item.is_dir() else [item]
        for path in files:
            if path.resolve() == output:
                if not item.is_dir():
                    raise ValueError(f"Output would overwrite the input CSV {path}.")
                continue
            with path.open(encoding="utf-8-sig", newline="") as stream:
                reader = csv.DictReader(stream)
                if "url" not in (reader.fieldnames or ()):
                    raise ValueError(f"{path} has no 'url' column.")
                for row in reader:
                    link = (row["url"] or "").strip()
                    if not link:
                        continue
                    document = scribd_document_link(link)
                    if not document:
                        raise ValueError(f"{path}, line {reader.line_num}: expected a Scribd document URL.")
                    doc_id, url = document
                    sources.setdefault(doc_id, ((row.get("title") or "").strip(), url))
    if not sources:
        raise ValueError("No Scribd document links were found in the input CSVs.")
    return sources


def recommendations_on_page(browser, source_id, source_url, timeout):
    browser.get(source_url)
    previous_links = ()

    def read_section(driver):
        nonlocal previous_links
        if browser_rate_limited(driver, include_requests=True):
            raise SearchRateLimitError(f"Scribd returned HTTP 429 for {source_url}.")
        if (document := scribd_document_link(driver.current_url)) is None or document[0] != source_id:
            return False
        links = driver.execute_script(
            """
            const sections = document.querySelectorAll('[data-e2e="recommender-list"]');
            const links = [];
            for (const section of sections) {
                const heading = section.querySelector('[data-e2e="list-title"], h2, h3');
                if (heading?.textContent.trim().toLowerCase() !== 'you might also like') continue;
                if (section.matches('[aria-busy="true"]') || section.querySelector('[aria-busy="true"]')) continue;
                for (const link of section.querySelectorAll('a[href]')) {
                    links.push([link.href, link.textContent.trim()]);
                }
            }
            return links;
            """
        )
        recommendations = {}
        for href, title in links:
            document = scribd_document_link(href, source_url)
            if document and document[0] != source_id:
                doc_id, url = document
                if doc_id not in recommendations or not recommendations[doc_id][1]:
                    recommendations[doc_id] = (url, " ".join(title.split()))
        current_links = tuple(recommendations.items())
        if current_links and current_links == previous_links:
            return recommendations
        previous_links = current_links
        return False

    return WebDriverWait(browser, timeout).until(read_section)


def save_source(connection, source_id, title, url, recommendations):
    with connection:
        insert = connection.execute("INSERT OR IGNORE INTO sources VALUES (?, ?, ?)", (source_id, title, url))
        if insert.rowcount:
            connection.executemany(
                "INSERT INTO recommendations VALUES (?, ?, ?, ?, ?)",
                (
                    (source_id, doc_id, rank, recommended_title, recommended_url)
                    for rank, (doc_id, (recommended_url, recommended_title)) in enumerate(
                        recommendations.items(), start=1
                    )
                ),
            )


def pending_sources(connection, sources):
    done = {row[0] for row in connection.execute("SELECT id FROM sources")}
    deferred = dict(connection.execute("SELECT id, attempts FROM deferred_sources"))
    pending = [source for source in sources.items() if source[0] not in done]
    return sorted(pending, key=lambda source: deferred.get(source[0], 0))


def collect(connection, pending, args):
    failed = False
    with webdriver.Chrome(options=chrome_options(args.show_browser)) as browser:
        browser.set_page_load_timeout(args.timeout)
        for index, (source_id, (title, url)) in enumerate(pending, start=1):
            if index > 1:
                time.sleep(args.delay)
            try:
                recommendations = recommendations_on_page(browser, source_id, url, args.timeout)
            except TimeoutException:
                print(f"[{index}/{len(pending)}] Recommendation section unavailable for {url}", file=sys.stderr)
                with connection:
                    connection.execute(
                        """
                        INSERT INTO deferred_sources VALUES (?, 1)
                        ON CONFLICT(id) DO UPDATE SET attempts = attempts + 1
                        """,
                        (source_id,),
                    )
                failed = True
                continue
            save_source(connection, source_id, title, url, recommendations)
            print(f"[{index}/{len(pending)}] {len(recommendations)} recommendations for {url}", file=sys.stderr)
    return int(failed)


def export_checkpoint(connection, output):
    with connection:
        connection.execute("BEGIN IMMEDIATE")
        rows = connection.execute(
            """
            SELECT s.title AS source_title, s.url AS source_url, r.rank,
                   r.title AS recommended_title, r.url AS recommended_url
            FROM sources AS s JOIN recommendations AS r ON s.id = r.source_id
            ORDER BY s.rowid, r.rank
            """
        )
        write_csv(output, (dict(row) for row in rows), fieldnames=FIELDS)
        return connection.execute("SELECT COUNT(*) FROM recommendations").fetchone()[0]


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("inputs", nargs="+", type=Path, help="Search result CSVs or folders containing them")
    parser.add_argument("-o", "--output", type=Path, default=Path("recommendations.csv"))
    parser.add_argument("--limit", type=int, help="Maximum new source documents to open this run")
    parser.add_argument("--delay", type=float, default=10, help="Seconds to wait between documents (default: 10)")
    parser.add_argument("--timeout", type=int, default=20, help="Seconds to wait for a document or section")
    parser.add_argument("--show-browser", action="store_true", help="Show Chrome during collection")
    args = parser.parse_args(argv)
    if args.timeout < 1 or args.delay < 0 or (args.limit is not None and args.limit < 1):
        parser.error("--timeout and --limit must be positive, and --delay must be nonnegative.")
    output = args.output.resolve()
    if output.suffix.lower() != ".csv":
        parser.error("The output filename must end in .csv.")
    checkpoint = output.with_suffix(".sqlite3")
    try:
        sources = read_sources(args.inputs, output)
        if output.exists() and not checkpoint.exists():
            parser.error(f"{output} already exists without its checkpoint. Choose another output filename.")
        output.parent.mkdir(parents=True, exist_ok=True)
        with closing(sqlite3.connect(checkpoint)) as connection:
            connection.row_factory = sqlite3.Row
            connection.execute("PRAGMA foreign_keys = ON")
            connection.executescript(SCHEMA)
            pending = pending_sources(connection, sources)[:args.limit]
            status = 0
            try:
                if pending:
                    status = collect(connection, pending, args)
            except SearchRateLimitError as error:
                print(f"{error} Collection stopped. Run the command again later to resume.", file=sys.stderr)
                status = RATE_LIMIT_EXIT
            except WebDriverException as error:
                print(str(error).splitlines()[0], file=sys.stderr)
                status = 1
            except KeyboardInterrupt:
                print("Collection stopped. Run the same command to resume.", file=sys.stderr)
                status = 130
            count = export_checkpoint(connection, output)
            completed = len(sources) - len(pending_sources(connection, sources))
    except (OSError, ValueError, csv.Error, sqlite3.Error) as error:
        print(f"Error: {error}", file=sys.stderr)
        return 1

    print(f"Saved {count} recommendation links to {output}. Completed {completed}/{len(sources)} source documents.")
    return status


if __name__ == "__main__":
    raise SystemExit(main())
