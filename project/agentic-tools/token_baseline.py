#!/usr/bin/env python3
"""30-day Claude spend by call label — the baseline for deciding which token-saving
changes are worth their effort (see the Haiku tiering / batch candidates).

Usage:  python token_baseline.py [days]        (needs the app's DATABASE_URL)

Columns: calls, avg in/out tokens, cache hit % (reads / all input), $ total, $ per call.
A label with many calls, low cache-hit % and a high $/call is the best saving target.
"""
import sys

import db


def main(days: int = 30) -> int:
    if not db.is_available():
        print("Database not configured — set DATABASE_URL (same as the API server) and retry.")
        return 1
    with db._conn() as conn, conn.cursor() as cur:
        cur.execute(
            """
            SELECT label, model, count(*),
                   avg(input_tokens)::int, avg(output_tokens)::int,
                   sum(cache_read_tokens), sum(input_tokens + cache_read_tokens + cache_write_tokens),
                   coalesce(sum(cost_usd), 0)
            FROM token_usage_calls
            WHERE called_at > now() - (%s || ' days')::interval
            GROUP BY label, model ORDER BY 8 DESC
            """,
            (str(int(days)),),
        )
        rows = cur.fetchall()
    total = sum(float(r[7]) for r in rows) or 1.0
    print(f"{'label':36} {'model':20} {'calls':>6} {'avg in':>8} {'avg out':>8} {'cache%':>7} {'$ total':>9} {'$/call':>8} {'share':>6}")
    for label, model, n, a_in, a_out, c_read, all_in, cost in rows:
        hit = 100.0 * (c_read or 0) / all_in if all_in else 0.0
        print(f"{(label or '?')[:36]:36} {(model or '?')[:20]:20} {n:>6} {a_in or 0:>8} {a_out or 0:>8} "
              f"{hit:>6.0f}% {float(cost):>9.2f} {float(cost)/n:>8.4f} {100*float(cost)/total:>5.0f}%")
    print(f"\nTotal {days}d: ${total:,.2f}")
    return 0


if __name__ == "__main__":
    sys.exit(main(int(sys.argv[1]) if len(sys.argv) > 1 else 30))
