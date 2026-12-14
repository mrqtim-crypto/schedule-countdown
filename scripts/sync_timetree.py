"""
TimeTree 共用日曆自動抓取與 AES-256-GCM 加密腳本
專供 GitHub Actions 定時排程使用，產出加密後的 timetree.enc.json
前端瀏覽器透過 Web Crypto API (PBKDF2-SHA256 + AES-GCM) 解密顯示
"""

import base64
import json
import os
import sys
from datetime import datetime, timedelta, timezone

from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.pbkdf2 import PBKDF2HMAC
from timetree_exporter.api.auth import login
from timetree_exporter.api.calendar import TimeTreeCalendar

TAIPEI_TZ = timezone(timedelta(hours=8))


def encrypt_payload(payload_dict: dict, passphrase: str) -> dict:
    """使用 PBKDF2-SHA256 + AES-256-GCM 加密 JSON（與瀏覽器 Web Crypto API 完全相容）"""
    salt = os.urandom(16)
    iv = os.urandom(12)
    iterations = 100000

    kdf = PBKDF2HMAC(
        algorithm=hashes.SHA256(),
        length=32,
        salt=salt,
        iterations=iterations,
    )
    key = kdf.derive(passphrase.encode("utf-8"))
    aesgcm = AESGCM(key)

    plaintext = json.dumps(payload_dict, ensure_ascii=False).encode("utf-8")
    ciphertext = aesgcm.encrypt(iv, plaintext, None)

    return {
        "v": 1,
        "alg": "PBKDF2-SHA256/AES-256-GCM",
        "iter": iterations,
        "salt": base64.b64encode(salt).decode("ascii"),
        "iv": base64.b64encode(iv).decode("ascii"),
        "data": base64.b64encode(ciphertext).decode("ascii"),
        "updatedAt": payload_dict["updatedAt"],
    }


def format_iso_taipei(ms: int, all_day: bool = False) -> str:
    dt = datetime.fromtimestamp(ms / 1000.0, tz=TAIPEI_TZ)
    if all_day:
        return dt.strftime("%Y-%m-%dT00:00:00")
    return dt.strftime("%Y-%m-%dT%H:%M:%S")


def build_date_string(start_ms: int, end_ms: int, all_day: bool) -> str:
    weekdays = ["一", "二", "三", "四", "五", "六", "日"]
    s_dt = datetime.fromtimestamp(start_ms / 1000.0, tz=TAIPEI_TZ)
    e_dt = datetime.fromtimestamp(end_ms / 1000.0, tz=TAIPEI_TZ) if end_ms else s_dt
    s_wd = weekdays[s_dt.weekday()]

    if all_day:
        if e_dt.date() > s_dt.date():
            return f"{s_dt.strftime('%Y/%m/%d')} – {e_dt.strftime('%m/%d')} (跨日)"
        return f"{s_dt.strftime('%Y/%m/%d')} ({s_wd})"

    if e_dt.date() > s_dt.date():
        return f"{s_dt.strftime('%Y/%m/%d')} ({s_wd}) {s_dt.strftime('%H:%M')} – {e_dt.strftime('%m/%d %H:%M')}"
    if end_ms and end_ms > start_ms:
        return f"{s_dt.strftime('%Y/%m/%d')} ({s_wd}) {s_dt.strftime('%H:%M')}–{e_dt.strftime('%H:%M')}"
    return f"{s_dt.strftime('%Y/%m/%d')} ({s_wd}) {s_dt.strftime('%H:%M')}"


def main():
    email = os.environ.get("TIMETREE_EMAIL", "").strip()
    password = os.environ.get("TIMETREE_PASSWORD", "").strip()
    cal_code = os.environ.get("TIMETREE_CALENDAR_CODE", "nEkHXNTZ_XIx").strip()
    passphrase = os.environ.get("TIMETREE_ENCRYPT_KEY", "0310").strip()
    output_path = os.environ.get("TIMETREE_OUTPUT_PATH", "timetree.enc.json").strip()

    if not email or not password:
        print("❌ 缺少環境變數 TIMETREE_EMAIL 或 TIMETREE_PASSWORD", file=sys.stderr)
        sys.exit(1)

    print("⏳ 正在登入 TimeTree...")
    session_id = login(email, password)
    tt_cal = TimeTreeCalendar(session_id)

    metadatas = [m for m in tt_cal.get_metadata() if m.get("deactivated_at") is None]
    target = next((m for m in metadatas if m.get("alias_code") == cal_code), None)
    if not target:
        print(f"❌ 找不到指定代碼的日曆: {cal_code}", file=sys.stderr)
        sys.exit(1)

    cal_id = target["id"]
    cal_name = target.get("name") or "共用日曆"
    print(f"✅ 已連線日曆：{cal_name} (code: {cal_code})")

    raw_events = tt_cal.get_events(cal_id, cal_name)

    # 保留過去 30 天至未來所有行程（讓當月月曆完整呈現，前端倒數清單會再濾出未來行程）
    cutoff_ms = int((datetime.now(TAIPEI_TZ) - timedelta(days=30)).timestamp() * 1000)

    normalized = []
    for ev in raw_events:
        # 跳過已刪除或無效事件
        if ev.get("deleted_at"):
            continue
        start_ms = ev.get("start_at")
        if not start_ms:
            continue
        end_ms = ev.get("end_at") or start_ms
        if end_ms < cutoff_ms:
            continue

        all_day = bool(ev.get("all_day"))
        start_iso = format_iso_taipei(start_ms, all_day)

        # 全天事件結束時間處理：TimeTree 全天事件 end_at 通常是最後一天的 00:00，為相容前端 exclusive 邏輯補至隔日 00:00
        if all_day:
            end_dt = datetime.fromtimestamp(end_ms / 1000.0, tz=TAIPEI_TZ)
            end_iso = (end_dt + timedelta(days=1)).strftime("%Y-%m-%dT00:00:00")
        else:
            end_iso = format_iso_taipei(end_ms, False)

        normalized.append({
            "id": str(ev.get("id") or ev.get("uuid") or f"tt_{start_ms}"),
            "title": (ev.get("title") or "(無標題)").strip(),
            "startDate": start_iso,
            "endDate": end_iso,
            "allDay": all_day,
            "dateString": build_date_string(start_ms, end_ms, all_day),
            "location": (ev.get("location") or "").strip(),
            "note": (ev.get("note") or "").strip(),
        })

    normalized.sort(key=lambda x: x["startDate"])

    now_iso = datetime.now(TAIPEI_TZ).strftime("%Y/%m/%d %H:%M")
    payload = {
        "updatedAt": now_iso,
        "calendarName": cal_name,
        "count": len(normalized),
        "events": normalized,
    }

    encrypted = encrypt_payload(payload, passphrase)
    with open(output_path, "w", encoding="utf-8") as f:
        json.dump(encrypted, f, ensure_ascii=False, indent=2)

    print(f"✅ 成功加密寫入 {output_path}（共 {len(normalized)} 筆行程，更新時間：{now_iso}）")


if __name__ == "__main__":
    main()
