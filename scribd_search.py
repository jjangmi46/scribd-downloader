"""Export Scribd search result metadata to CSV."""

import argparse
import csv
from datetime import date
from pathlib import Path
import re
import sys
from tempfile import NamedTemporaryFile
import time
from urllib.parse import parse_qsl, urlencode, urljoin, urlsplit

from bs4 import BeautifulSoup, Tag
from selenium import webdriver
from selenium.common.exceptions import TimeoutException, WebDriverException
from selenium.webdriver.chrome.options import Options
from selenium.webdriver.common.by import By
from selenium.webdriver.support.ui import WebDriverWait


SCRIBD_URL = "https://www.scribd.com/"
CARDS = '[data-e2e="ugc-search-results"] [data-e2e="list_item"]'
NEXT_PAGE = 'nav[aria-label="Pagination" i] [aria-label="next" i], nav a[rel="next"]'
CSV_FIELDS = ("title", "uploader", "upload_date", "url")
DOCUMENT_PATH = re.compile(r"^/(?:document|doc|presentation)/([0-9]+)(?:/|$)")
RESULT_COUNT = re.compile(r"^([0-9][0-9,]*)\+?\s+results?\b", re.IGNORECASE)
NO_RESULTS = re.compile(
    r"^(?:no (?:search )?results\b|we (?:couldn't|could not) find any results\b)", re.IGNORECASE
)
MONTHS = (
    "January", "February", "March", "April", "May", "June",
    "July", "August", "September", "October", "November", "December",
)
RETRY_MESSAGE = "A problem occurred while searching, please try again"
PAGE_DELAY_SECONDS = 3
RATE_LIMIT_EXIT = 3


class RetryableSearchError(RuntimeError):
    """Scribd displayed a search error and asked the reader to try again."""


class SearchRateLimitError(RuntimeError):
    """Scribd asked the client to stop sending requests for now."""


def scribd_document_link(href, base_url=SCRIBD_URL):
    """Return a Scribd document ID and URL without tracking parameters."""
    try:
        url = urlsplit(urljoin(base_url, href))
        host = url.hostname or ""
    except ValueError:
        return None
    document = DOCUMENT_PATH.match(url.path)
    if not document or url.scheme not in {"http", "https"}:
        return None
    if host != "scribd.com" and not host.endswith(".scribd.com"):
        return None
    if url.username or url.password:
        return None
    return document[1], url._replace(query="", fragment="").geturl()


def chrome_options(show_browser):
    options = Options()
    options.page_load_strategy = "eager"
    options.add_argument("--window-size=1440,1000")
    options.add_experimental_option("prefs", {"intl.accept_languages": "en-US,en"})
    if not show_browser:
        options.add_argument("--headless=new")
    return options


def browser_rate_limited(browser, include_requests):
    return browser.execute_script(
        """
        const [navigation] = performance.getEntriesByType('navigation');
        if (navigation?.responseStatus === 429) return true;
        return arguments[0] && performance.getEntriesByType('resource').some(entry =>
            entry.responseStatus === 429 &&
            ['fetch', 'xmlhttprequest'].includes(entry.initiatorType) &&
            new URL(entry.name).origin === location.origin
        );
        """,
        include_requests,
    )


def normalize_date(value):
    """Convert Scribd's English display date to ISO without using the OS locale."""
    value = re.sub(r"^on\s+", "", value, flags=re.IGNORECASE)
    match = re.fullmatch(r"([A-Za-z]+) (\d{1,2}), (\d{4})", value)
    if match:
        month, day, year = match.groups()
        try:
            return date(int(year), MONTHS.index(month.title()) + 1, int(day)).isoformat()
        except ValueError:
            pass
    return value


def parse_page(html, base_url=SCRIBD_URL):
    """Return document rows in display order and the advertised result count."""
    soup = BeautifulSoup(html, "html.parser")
    rows = []
    for card in soup.select(CARDS):
        title = card.select_one('[data-e2e="title"]')
        link = None
        if title:
            link = title if title.name == "a" and title.get("href") else title.find_parent("a", href=True)
        if link is None:
            link = card.select_one('a[class*="ListItem-module_linkOverlay"][href]')
        if link is None:
            continue

        document = scribd_document_link(link["href"], base_url)
        if not document:
            continue
        doc_id, url = document

        uploader = ""
        upload_date = ""
        byline = card.select_one('[class*="SingleAuthorByline-module_documentLabelAndByline"]')
        if byline:
            author = byline.select_one('a[href*="/users/"], a[class*="singleAuthorLink"]')
            timestamp = byline.select_one("time[datetime]")
            if author:
                uploader = author.get_text(" ", strip=True)
                date_parts = (
                    sibling.get_text(" ", strip=True) if isinstance(sibling, Tag) else str(sibling)
                    for sibling in author.next_siblings
                )
                upload_date = normalize_date(" ".join(" ".join(date_parts).split()))
            if timestamp:
                upload_date = timestamp["datetime"].split("T", 1)[0]

        row = {
            "title": (title or link).get_text(" ", strip=True),
            "uploader": uploader,
            "upload_date": upload_date,
            "url": url,
        }
        rows.append((doc_id, row))

    total = None
    search = soup.select_one('[data-e2e="search-app"]') or soup
    for label in search.select("p, h1, h2, h3, [role=status]"):
        label_text = label.get_text(" ", strip=True)
        count = RESULT_COUNT.match(label_text)
        if count:
            total = int(count[1].replace(",", ""))
            break
        if not rows and NO_RESULTS.match(label_text):
            total = 0
            break
    return rows, total


def iter_search_pages(driver, query, timeout):
    search_url = urljoin(SCRIBD_URL, "search?" + urlencode({"query": query}))
    driver.get(search_url)
    wait = WebDriverWait(driver, timeout)
    seen_pages = set()
    previous_ids = ()
    previous_url = None
    page_number = 1

    def loaded_page(browser):
        html = browser.page_source
        rows, total = parse_page(html, browser.current_url)
        ids = tuple(doc_id for doc_id, _ in rows)
        if ids and ids != previous_ids:
            return ids, rows, total
        search_error = False
        if RETRY_MESSAGE in html:
            alerts = browser.find_elements(By.CSS_SELECTOR, '[role="alert"]')
            search_error = any(RETRY_MESSAGE in alert.text for alert in alerts)
        if browser_rate_limited(browser, include_requests=search_error):
            raise SearchRateLimitError(f"Scribd rate-limited page {page_number} (HTTP 429). Try again later.")
        if search_error:
            raise RetryableSearchError(RETRY_MESSAGE)
        if page_number == 1 and total == 0:
            return ids, rows, total
        return False

    while True:
        for attempt in range(3):
            try:
                ids, rows, total = wait.until(loaded_page)
                break
            except RetryableSearchError as error:
                if attempt == 2 or driver.current_url == previous_url:
                    raise RuntimeError(f"Scribd search page {page_number}: {error}") from error
                print(f"Retrying Scribd search page {page_number}.", file=sys.stderr)
                time.sleep(5 * (2 ** attempt))
                driver.refresh()
            except TimeoutException as error:
                raise RuntimeError(
                    f"Scribd search page {page_number} did not show new results within {timeout}s."
                ) from error
        if ids in seen_pages:
            raise RuntimeError(f"Scribd search page {page_number} repeated an earlier page.")
        seen_pages.add(ids)
        yield rows, total

        next_button = next(
            (button for button in driver.find_elements(By.CSS_SELECTOR, NEXT_PAGE)
             if button.is_displayed() and button.is_enabled() and button.get_attribute("aria-disabled") != "true"),
            None,
        )
        if next_button is None:
            return
        time.sleep(PAGE_DELAY_SECONDS)
        previous_url = driver.current_url
        current_url = urlsplit(previous_url)
        parameters = parse_qsl(current_url.query, keep_blank_values=True)
        if ("page", str(page_number)) in parameters:
            # Once Scribd exposes its numbered URL, load the next public page directly.
            next_query = urlencode([
                (key, str(page_number + 1) if key == "page" else value)
                for key, value in parameters
            ])
            driver.get(current_url._replace(query=next_query).geturl())
        else:
            driver.execute_script(
                "performance.clearResourceTimings(); arguments[0].scrollIntoView({block: 'center'});",
                next_button,
            )
            next_button.click()
        previous_ids = ids
        page_number += 1


def write_csv(path, rows, fieldnames=CSV_FIELDS):
    temporary = NamedTemporaryFile(
        mode="w", dir=path.parent, encoding="utf-8-sig", newline="", delete=False
    )
    pending = Path(temporary.name)
    try:
        with temporary as stream:
            writer = csv.DictWriter(stream, fieldnames=fieldnames)
            writer.writeheader()
            writer.writerows(rows)
        pending.replace(path)
    finally:
        pending.unlink(missing_ok=True)


def export_csv(query, html, output, show_browser, timeout):
    rows = {}
    total = None
    failure = None
    rate_limited = False
    try:
        if html is not None:
            cards, total = parse_page(html.read_bytes())
            if not cards and total != 0:
                raise RuntimeError("No Scribd search results were recognized in the saved page.")
            rows.update(cards)
        else:
            with webdriver.Chrome(options=chrome_options(show_browser)) as driver:
                driver.set_page_load_timeout(timeout)
                for number, (cards, reported_total) in enumerate(
                    iter_search_pages(driver, query, timeout), start=1
                ):
                    for doc_id, row in cards:
                        rows.setdefault(doc_id, row)
                    if total is None:
                        total = reported_total
                    print(f"Page {number}: {len(cards)} results ({len(rows)} unique so far).", file=sys.stderr)
            if total is not None and len(rows) < total:
                failure = f"Scribd reported {total} results, but pagination yielded {len(rows)} unique documents."
    except (OSError, RuntimeError, WebDriverException) as error:
        failure = str(error).splitlines()[0] or type(error).__name__
        rate_limited = isinstance(error, SearchRateLimitError)

    status = RATE_LIMIT_EXIT if rate_limited else int(failure is not None)
    if failure:
        print(f"Error: {failure}", file=sys.stderr)
        if not rows:
            return status
        output = output.with_name(f"{output.stem}.partial{output.suffix}")
    try:
        write_csv(output, rows.values())
    except OSError as error:
        print(f"Could not save {output}: {error}", file=sys.stderr)
        return status or 1

    print(f"Saved {len(rows)} results to {output}")
    missing = sum(not row["uploader"] or not row["upload_date"] for row in rows.values())
    if missing:
        print(f"{missing} results had no uploader or upload date on the search page.", file=sys.stderr)
    if html is not None and total is not None and total > len(rows):
        print(f"The saved page contains {len(rows)} of the {total} reported results.", file=sys.stderr)
    return status


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    source = parser.add_mutually_exclusive_group(required=True)
    source.add_argument("query", nargs="?", help="Scribd search query")
    source.add_argument("--html", type=Path, help="Read a saved search page")
    source.add_argument("--queries-file", type=Path, help="Read one search query per line")
    parser.add_argument("-o", "--output", type=Path, help="Output CSV, or an output folder for --queries-file")
    parser.add_argument("--show-browser", action="store_true", help="Show Chrome during a live search")
    parser.add_argument("--timeout", type=int, default=30, help="Seconds to wait for each live search page")
    args = parser.parse_args(argv)
    if args.query is not None and not args.query.strip():
        parser.error("The search query must not be empty.")
    if args.timeout < 1:
        parser.error("--timeout must be at least 1 second.")

    if args.queries_file is None:
        output = args.output or Path("scribd-results.csv")
        return export_csv((args.query or "").strip(), args.html, output, args.show_browser, args.timeout)

    output_dir = args.output or Path("scribd-results")
    try:
        lines = args.queries_file.read_text(encoding="utf-8-sig").splitlines()
        queries = list(dict.fromkeys(line.strip() for line in lines if line.strip()))
        if not queries:
            parser.error("The query file is empty.")
        output_dir.mkdir(parents=True, exist_ok=True)
    except (OSError, UnicodeError) as error:
        parser.error(str(error))

    status = 0
    filenames = set()
    for index, query in enumerate(queries, start=1):
        slug = re.sub(r"[^\w-]+", "-", query).strip("-_")[:100] or "query"
        stem = f"scribd-{slug}"
        while stem.casefold() in filenames:
            stem += f"-{index}"
        filenames.add(stem.casefold())
        print(f"Searching for {query!r} ({index}/{len(queries)}).", file=sys.stderr)
        result = export_csv(query, None, output_dir / f"{stem}.csv", args.show_browser, args.timeout)
        if result == RATE_LIMIT_EXIT:
            return result
        status = max(status, result)
    return status


if __name__ == "__main__":
    raise SystemExit(main())
