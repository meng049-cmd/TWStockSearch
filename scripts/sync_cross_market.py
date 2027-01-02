"""Archive official TWSE/TAIFEX observations by trading date."""
import argparse
from concurrent.futures import ThreadPoolExecutor
import datetime as dt
from html.parser import HTMLParser
import json
import math
import re
import time
from urllib.parse import urlencode
from urllib.request import Request, urlopen

from sync_market import ROOT, TZ_TAIPEI
from sync_research import atomic
from update_data import number

TWSE = 'https://www.twse.com.tw/rwd/zh/'
TAIFEX = 'https://www.taifex.com.tw/cht/3/'
SOURCES = {
    'cash': TWSE + 'fund/BFI82U',
    'breadth': TWSE + 'fund/T86',
    'futures': TAIFEX + 'futContractsDate',
    'put': TAIFEX + 'callsAndPutsDate',
    'tx': TAIFEX + 'futDailyMarketReport',
    'iv': TAIFEX + 'optDailyMarketReport',
}


def fetch(url, **params):
    req = Request(url + '?' + urlencode(params), headers={'User-Agent': 'TWStockSearch/1.0'})
    for attempt in range(3):
        try:
            with urlopen(req, timeout=35) as response:
                return response.read().decode('utf-8-sig')
        except Exception:
            if attempt == 2:
                raise
            time.sleep(1 + attempt * 2)


class TableRows(HTMLParser):
    def __init__(self, html):
        super().__init__()
        self.rows = []
        self.row = self.cell = None
        self.feed(html)

    def handle_starttag(self, tag, attrs):
        if tag == 'tr':
            self.row = []
        if tag in ('th', 'td') and self.row is not None:
            self.cell = []

    def handle_data(self, data):
        if self.cell is not None:
            self.cell.append(data)

    def handle_endtag(self, tag):
        if tag in ('th', 'td') and self.cell is not None:
            self.row.append(re.sub(r'\s+', '', ''.join(self.cell)))
            self.cell = None
        if tag == 'tr' and self.row is not None:
            self.rows.append(self.row)
            self.row = self.cell = None


def dated_json(source, day, **extra):
    key = day.strftime('%Y%m%d')
    obj = json.loads(fetch(SOURCES[source], response='json', **extra))
    if obj.get('stat') != 'OK' or obj.get('date') != key:
        raise ValueError('官方報表尚未取得或日期不符')
    return obj


def cash_flow(date):
    obj = dated_json('cash', date, dayDate=date.strftime('%Y%m%d'), type='day')
    label = obj['fields'].index('單位名稱')
    net = obj['fields'].index('買賣差額')
    return next(number(row[net]) for row in obj['data']
                if '外資及陸資' in row[label] and '不含外資自營商' in row[label])


def stock_breadth(date):
    obj = dated_json('breadth', date, date=date.strftime('%Y%m%d'), selectType='ALLBUT0999')
    code = obj['fields'].index('證券代號')
    name = obj['fields'].index('證券名稱')
    net = next(i for i, field in enumerate(obj['fields'])
               if '外陸資買賣超股數' in field and '不含外資自營商' in field)
    values = [number(row[net]) for row in obj['data']
              if re.fullmatch(r'[1-9]\d{3}', row[code].strip())
              and not any(token in row[name].upper() for token in ('ETF', '正2', '反1', '槓桿', '反向'))]
    values = [value for value in values if value is not None and value != 0]
    return {'sold': sum(value < 0 for value in values), 'traded': len(values)} if values else None


def taifex_rows(source, date, **extra):
    key = date.strftime('%Y/%m/%d')
    html = fetch(SOURCES[source], queryDate=key, doQuery=1, **extra)
    if source in ('futures', 'put'):
        date_pattern = r'日期\s*' + key
    else:
        date_pattern = key + r'(?:&nbsp;|\s)+.*?一般交易時段行情表'
    if not re.search(date_pattern, html) and not (
        source in ('tx', 'iv') and re.search(key + r'\s*(?:&nbsp;|\s)+', html)
    ):
        raise ValueError('期交所報表日期不符')
    return TableRows(html).rows


def foreign_positions(rows, product, right=None):
    in_product = False
    in_right = right is None
    for row in rows:
        if len(row) < 4:
            continue
        if row[0].isdigit() and len(row) >= 4:
            in_product = row[1] == product
            in_right = right is None
        if not in_product:
            continue
        if right and ('買權' in row or '賣權' in row):
            in_right = right in row
        if in_right and ('外資' in row or '外資及陸資' in row):
            identity = next(i for i, value in enumerate(row) if value in ('外資', '外資及陸資'))
            values = row[identity + 1:]
            if len(values) != 12:
                raise ValueError('法人報表欄位異動')
            first, second, net = (number(values[i]) for i in (6, 8, 10))
            if first is not None and second is not None and first - second == net:
                return {'buy': int(first), 'sell': int(second)}
    raise ValueError('找不到指定商品外資部位')


def daily_quotes(rows, product):
    fields = []
    for row in rows:
        if row[:2] == ['契約', '到期月份(週別)']:
            fields = row
        if row and row[0] == product and len(row) == len(fields):
            yield dict(zip(fields, row))


def normal(x):
    return 0.5 * (1 + math.erf(x / math.sqrt(2)))


def implied_vol(price, forward, strike, years, is_call):
    direction = 1 if is_call else -1
    if not max(direction * (forward - strike), 0) < price < (forward if is_call else strike):
        return None
    lo, hi = 0.00001, 3.0
    for _ in range(36):
        vol = (lo + hi) / 2
        deviation = vol * math.sqrt(years)
        d1 = math.log(forward / strike) / deviation + deviation / 2
        d2 = d1 - deviation
        estimate = direction * (forward * normal(direction * d1) - strike * normal(direction * d2))
        if estimate < price:
            lo = vol
        else:
            hi = vol
    return (lo + hi) * 50 if lo < 1.499 else None


def option_skews(quotes, futures, day):
    by_expiry = {}
    for quote in quotes:
        month = quote['到期月份(週別)']
        future = futures.get(month)
        expiry = quote.get('契約到期日', '')
        if not future or not re.fullmatch(r'\d{8}', expiry):
            continue
        days = (dt.datetime.strptime(expiry, '%Y%m%d').date() - day).days
        if not 10 <= days <= 50:
            continue
        strike = number(quote['履約價'])
        price = number(quote['結算價'])
        volume = number(quote.get('*一般交易時段成交量'))
        side = quote['買賣權']
        if not strike or not price or not volume or side not in ('Put', 'Call'):
            continue
        moneyness = strike / future['settle']
        if (side == 'Put' and moneyness >= 1) or (side == 'Call' and moneyness <= 1):
            continue
        vol = implied_vol(price, future['settle'], strike, days / 365, side == 'Call')
        if vol is not None:
            by_expiry.setdefault(expiry, {'days': days, 'Put': [], 'Call': []})[side].append((moneyness, vol))

    def at(points, target):
        for left, right in zip(sorted(points), sorted(points)[1:]):
            if left[0] <= target <= right[0] and 0 < right[0] - left[0] <= .02:
                return left[1] + (right[1] - left[1]) * (target - left[0]) / (right[0] - left[0])
        return None

    result = {}
    for expiry, chain in by_expiry.items():
        put = at(chain['Put'], math.exp(-.02))
        call = at(chain['Call'], math.exp(.02))
        if put is not None and call is not None:
            result[expiry] = {'days': chain['days'], 'putIV': round(put, 3),
                              'callIV': round(call, 3), 'skew': round(put - call, 3)}
    return result


def update_day(day, row):
    row = dict(row)
    errors = {}
    report_args = {'queryType': 2, 'marketCode': 0}
    def save(key, get):
        if key in row:
            return
        try:
            value = get()
            if value is None or value == {}:
                raise ValueError('無有效資料')
            row[key] = value
        except Exception as exc:
            errors[key] = str(exc)[:150]

    save('cash', lambda: cash_flow(day))
    save('breadth', lambda: stock_breadth(day))
    # Holidays return no dated TWSE or futures report.
    save('futures', lambda: foreign_positions(
        taifex_rows('futures', day, queryType=1), '臺股期貨'))
    if 'cash' not in row and 'breadth' not in row and 'futures' not in row:
        return row, errors
    save('put', lambda: foreign_positions(
        taifex_rows('put', day, queryType=1), '臺指選擇權', '賣權'))

    def futures_quotes():
        result = {}
        for quote in daily_quotes(taifex_rows('tx', day, commodity_id='TX', **report_args), 'TX'):
            month = quote['到期月份(週別)']
            if not re.fullmatch(r'\d{6}', month):
                continue
            settle = number(quote.get('結算價'))
            if settle and settle > 0:
                result[month] = {'settle': settle, 'oi': number(quote.get('*未沖銷契約量'))}
        return result

    save('tx', futures_quotes)
    if row.get('tx'):
        save('iv', lambda: option_skews(
            daily_quotes(taifex_rows('iv', day, commodity_id='TXO', **report_args), 'TXO'),
            row['tx'], day))
    return row, errors


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--days', type=int, default=40, help='calendar days to check and backfill')
    args = parser.parse_args()
    now = dt.datetime.now(TZ_TAIPEI)
    end = now.date() - dt.timedelta(days=now.hour < 17)
    path = ROOT / 'data/cross-market.json'
    cached = json.loads(path.read_text()) if path.exists() else {}
    records = {row['date']: row for row in cached.get('rows', [])}
    days = [end - dt.timedelta(days=i) for i in range(max(args.days, 1))]
    days = [day for day in days if day.weekday() < 5]

    def pull(day):
        key = day.isoformat()
        return key, *update_day(day, records.get(key, {'date': key}))

    errors = {}
    with ThreadPoolExecutor(max_workers=2) as pool:
        for key, row, issues in pool.map(pull, days):
            if len(row) > 1:
                records[key] = row
            if issues:
                errors[key] = issues

    rows = [records[key] for key in sorted(records)]
    payload = {'rows': rows, 'issues': dict(list(errors.items())[:10])}
    if payload != {key: cached.get(key) for key in payload}:
        atomic(path, {'checkedAt': now.isoformat(), **payload})
    print(f'{len(rows)} trading dates through {rows[-1]["date"] if rows else "unavailable"}; '
          f'{len(errors)} queried dates had missing fields or no session')


if __name__ == '__main__':
    main()
