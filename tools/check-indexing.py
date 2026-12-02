"""Verify storefront SEO output and optionally record live HTTP responses."""

import argparse
import csv
import json
import re
import sys
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from html.parser import HTMLParser
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.parse import unquote, urljoin, urlsplit
from urllib.request import Request, urlopen
from xml.etree import ElementTree as ET

ROOT = Path(__file__).resolve().parents[1]
BASE = "https://www.eliraliving.com"
NS = {"s": "http://www.sitemaps.org/schemas/sitemap/0.9",
      "h": "http://www.w3.org/1999/xhtml", "g": "http://base.google.com/ns/1.0"}
RETIRED = ["/sv/", "/luggage-bag.html"]


class Page(HTMLParser):
    def __init__(self, source):
        super().__init__(convert_charrefs=True)
        self.lang = self.canonical = self.robots = self.description = ""
        self.title = ""
        self.in_title = False
        self.alternates = {}
        self.links = set()
        self.locale_destinations = {}
        self.feed(source)

    def handle_starttag(self, tag, attrs):
        attrs = dict(attrs)
        if tag == "html":
            self.lang = attrs.get("lang", "")
        elif tag == "title":
            self.in_title = True
        elif tag == "a" and attrs.get("href"):
            self.links.add(attrs["href"])
        elif tag == "option" and attrs.get("data-destination"):
            self.locale_destinations[attrs["value"]] = attrs["data-destination"]
        elif tag == "link" and attrs.get("rel") == "canonical":
            self.canonical = attrs.get("href", "")
        elif tag == "link" and attrs.get("rel") == "alternate" and attrs.get("hreflang"):
            self.alternates[attrs["hreflang"]] = attrs.get("href", "")
        elif tag == "meta" and attrs.get("name") in {"robots", "description"}:
            setattr(self, attrs["name"], attrs.get("content", ""))

    def handle_endtag(self, tag):
        if tag == "title":
            self.in_title = False

    def handle_data(self, data):
        if self.in_title:
            self.title += data


def local_file(url):
    path = unquote(urlsplit(url).path).lstrip("/")
    if not path or path.endswith("/"):
        path += "index.html"
    return ROOT / path


def fetch(url):
    try:
        req = Request(url, headers={"User-Agent": "EliraStorefrontVerification/1.0"})
        with urlopen(req, timeout=15) as result:
            return result.status, result.url, result.headers.get("X-Robots-Tag", ""), result.read().decode("utf-8")
    except HTTPError as err:
        return err.code, err.url, "", ""
    except (URLError, TimeoutError) as err:
        return "request failed", str(err), "", ""


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--live", action="store_true", help="Check HTTP and HTML on the public store")
    parser.add_argument("--csv", type=Path, help="Write the URL-level register to this path")
    args = parser.parse_args()
    sitemap_source = fetch(BASE + "/sitemap.xml")[3] if args.live else (ROOT / "sitemap.xml").read_text(encoding="utf-8")
    sitemap = ET.fromstring(sitemap_source)
    entries = sitemap.findall("s:url", NS)
    urls = [entry.findtext("s:loc", namespaces=NS) for entry in entries]
    url_set = set(urls)
    errors = set()
    if len(url_set) != len(urls):
        errors.add("Duplicate sitemap URLs")
    sitemap_alts = {url: {alt.get("hreflang"): alt.get("href") for alt in entry.findall("h:link", NS)}
                    for url, entry in zip(urls, entries)}
    checked_urls = urls + [BASE + path for path in RETIRED]
    if args.live:
        with ThreadPoolExecutor(max_workers=5) as pool:
            observations = dict(zip(checked_urls, pool.map(fetch, checked_urls)))
    else:
        observations = {url: (200, url, "", local_file(url).read_text(encoding="utf-8"))
                        if local_file(url).is_file() else (404, url, "", "") for url in checked_urls}
    pages = {url: Page(source) for url, (status, _, _, source) in observations.items() if status == 200}
    inbound = Counter()
    for url, page in pages.items():
        for href in page.links:
            target = urlsplit(urljoin(url, href))
            if target.netloc == urlsplit(BASE).netloc and target.path:
                target_url = BASE + target.path
                inbound[target_url] += int(target_url != url)
                if target_url in checked_urls and observations[target_url][0] != 200:
                    errors.add(f"Broken link: {url} -> {target_url}")
                elif not args.live and not local_file(target_url).exists() and not href.startswith("https://"):
                    errors.add(f"Missing local target: {url} -> {target_url}")

    rows = []
    titles = Counter(page.title for page in pages.values())
    descriptions = Counter(page.description for page in pages.values())
    for url in checked_urls:
        path = urlsplit(url).path
        status, final_url, x_robots, _ = observations[url]
        page = pages.get(url)
        issues = []
        if url in url_set:
            if status != 200 or final_url != url:
                issues.append("sitemap URL not direct 200")
            if page:
                if page.canonical != url:
                    issues.append("canonical mismatch")
                if "noindex" in (page.robots + x_robots).lower():
                    issues.append("unexpected noindex")
                if not page.title or not page.description:
                    issues.append("missing title or description")
                if page.alternates != sitemap_alts[url]:
                    issues.append("HTML and sitemap hreflang differ")
                if page.locale_destinations:
                    for lang in {"en", "de", "nl", "fi", "fr", "it", "cs"}:
                        target = BASE + page.locale_destinations.get(lang, "")
                        expected = page.alternates.get(lang, f"{BASE}/{lang}/blog/")
                        if target != expected or target not in url_set:
                            issues.append(f"invalid language selector destination: {lang}")
                for lang, alt in page.alternates.items():
                    other = pages.get(alt)
                    if not other or other.canonical != alt or (lang != "x-default" and other.lang != lang):
                        issues.append(f"invalid hreflang destination: {lang}")
                    elif other.alternates.get(page.lang) != url:
                        issues.append(f"non-reciprocal hreflang: {lang}")
                if "/products/" in path or "/blog/" in path:
                    if not inbound[url]:
                        issues.append("no inbound link from sitemap pages")
        elif status not in (404, 410) or inbound[url]:
            issues.append("retired URL is live or internally linked")
        errors.update(f"{url}: {issue}" for issue in issues)
        page_type = "retired" if path in RETIRED else ("product" if "/products/" in path else
                    "article" if "/blog/" in path and path.endswith(".html") else
                    "legal" if re.search(r"/(privacy|terms|impressum|withdrawal)\.html$", path) else "storefront")
        rows.append({
            "url": url, "language": page.lang if page else "", "page_type": page_type, "status": status,
            "in_sitemap": url in url_set, "canonical": page.canonical if page else "",
            "google_selected_canonical": "not inspected", "robots": page.robots if page else "",
            "x_robots_tag": x_robots, "inbound_pages": inbound[url], "intended_indexable": url in url_set,
            "search_console_reason": "not retrieved", "problems": "; ".join(issues),
            "corrective_action": "retain retirement" if page_type == "retired" and not issues else "",
            "verification": ("live" if args.live else "build") + (": issue" if issues else ": pass"),
        })

    prices = json.loads((ROOT / "assets/data/prices.json").read_text(encoding="utf-8"))
    for feed_file in ROOT.glob("feed-*.xml"):
        feed = ET.parse(feed_file)
        items = feed.findall("channel/item")
        if len(items) != len(prices["prices"]):
            errors.add(f"{feed_file.name}: wrong product count")
        for item in items:
            url = item.findtext("g:link", namespaces=NS)
            id_ = Path(urlsplit(url).path).stem
            expected = f'{prices["prices"][id_] / 100:.2f} {prices["currency"]}'
            if item.findtext("g:price", namespaces=NS) != expected or url not in url_set:
                errors.add(f"{feed_file.name}: price or canonical URL mismatch for {id_}")

    if args.csv:
        with args.csv.open("w", newline="", encoding="utf-8-sig") as file:
            writer = csv.DictWriter(file, fieldnames=rows[0].keys())
            writer.writeheader()
            writer.writerows(rows)
    print(f"{len(urls)} sitemap URLs, {len(RETIRED)} retired URLs; {len(errors)} issues")
    print(f"Duplicate titles: {sum(count > 1 for count in titles.values())}; "
          f"duplicate descriptions: {sum(count > 1 for count in descriptions.values())}")
    for error in sorted(errors):
        print(error)
    return bool(errors)


if __name__ == "__main__":
    sys.exit(main())
