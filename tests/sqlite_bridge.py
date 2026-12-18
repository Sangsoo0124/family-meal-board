#!/usr/bin/env python3
"""Node 20 이하에서 테스트를 돌리기 위한 작은 SQLite 브리지.

테스트(tests/api.test.mjs)의 D1 흉내를 Python sqlite3 의 메모리 DB로 처리한다.
stdin 으로 한 줄에 하나씩 JSON 요청을 읽고, stdout 으로 JSON 응답을 한 줄씩 쓴다.

요청: {"id": 1, "mode": "exec|get|all|run", "sql": "...", "args": [...]}
응답: {"id": 1, "ok": true, "row": {...}|null, "rows": [...], "changes": n}
"""
import json
import sqlite3
import sys


def main() -> None:
    conn = sqlite3.connect(":memory:")
    conn.row_factory = sqlite3.Row
    try:
        conn.execute("PRAGMA foreign_keys = ON")
    except sqlite3.Error:
        pass

    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        req_id = None
        try:
            req = json.loads(line)
            req_id = req.get("id")
            mode = req.get("mode", "all")
            sql = req.get("sql", "")
            args = req.get("args") or []
            if mode == "exec":
                conn.executescript(sql)
                conn.execute("PRAGMA foreign_keys = ON")
                out = {"id": req_id, "ok": True, "rows": []}
            elif mode == "get":
                cur = conn.execute(sql, args)
                row = cur.fetchone()
                out = {"id": req_id, "ok": True, "row": dict(row) if row is not None else None}
            elif mode == "all":
                cur = conn.execute(sql, args)
                rows = [dict(r) for r in cur.fetchall()]
                out = {"id": req_id, "ok": True, "rows": rows}
            else:  # run
                cur = conn.execute(sql, args)
                conn.commit()
                out = {"id": req_id, "ok": True, "changes": cur.rowcount}
        except Exception as exc:  # noqa: BLE001 - 오류를 그대로 테스트로 전달
            out = {"id": req_id, "ok": False, "error": f"{type(exc).__name__}: {exc}"}
        sys.stdout.write(json.dumps(out, ensure_ascii=False) + "\n")
        sys.stdout.flush()


if __name__ == "__main__":
    main()
