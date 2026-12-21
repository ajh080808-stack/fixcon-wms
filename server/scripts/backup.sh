#!/usr/bin/env bash
# 픽스콘 운영 DB(Supabase / PostgreSQL) 일일 백업. 매일 03:20 KST cron.
#   crontab:  deploy/fixcon-backup.cron  참고
#   20 3 * * * /opt/fixcon-sync/server/scripts/backup.sh >> /var/log/fixcon-backup.log 2>&1
#
# - DATABASE_URL 은 /opt/fixcon-sync/server/.env 에서 읽는다(비밀번호는 로그에 남기지 않는다).
# - 임시 파일에 먼저 받아 gzip 무결성·CREATE TABLE 개수·최소 크기를 확인한 뒤에만
#   /opt/fixcon-backup/fixcon-YYYYMMDD.sql.gz 로 옮긴다(실패 시 빈 .gz 를 남기지 않는다).
# - 보관: 7일 보관 + 일요일 백업은 4주(28일) 보관.
# - 읽기 전용이다(pg_dump 는 SELECT 만 한다). 아날로 백업 경로(/opt/analo-backup)와 완전히 분리.
set -Eeuo pipefail

APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BACKUP_DIR="${BACKUP_DIR:-/opt/fixcon-backup}"
KEEP_DAYS="${KEEP_DAYS:-7}"
WEEKLY_KEEP_DAYS="${WEEKLY_KEEP_DAYS:-28}"
MIN_BYTES="${MIN_BYTES:-1024}"
PG_DUMP_BIN="${PG_DUMP_BIN:-}"

log() { echo "[$(date -Is)] $*"; }
die() { echo "[$(date -Is)] ERROR: $*" >&2; exit "${2:-1}"; }

pick_pg_dump() {
  if [[ -n "$PG_DUMP_BIN" ]]; then
    [[ -x "$PG_DUMP_BIN" ]] || die "PG_DUMP_BIN 이 실행 가능한 파일이 아님: $PG_DUMP_BIN" 2
    echo "$PG_DUMP_BIN"; return
  fi
  local v
  for v in 17 18 16; do
    if [[ -x "/usr/lib/postgresql/$v/bin/pg_dump" ]]; then
      echo "/usr/lib/postgresql/$v/bin/pg_dump"; return
    fi
  done
  command -v pg_dump || die "pg_dump 를 찾을 수 없음" 2
}

if [[ -z "${DATABASE_URL:-}" && -f "$APP_DIR/.env" ]]; then
  DATABASE_URL="$(grep -E '^DATABASE_URL=' "$APP_DIR/.env" | head -1 | cut -d= -f2-)"
  DATABASE_URL="${DATABASE_URL%\"}"; DATABASE_URL="${DATABASE_URL#\"}"
  DATABASE_URL="${DATABASE_URL%\'}"; DATABASE_URL="${DATABASE_URL#\'}"
fi
[[ -n "${DATABASE_URL:-}" ]] || die "DATABASE_URL 없음" 2

mkdir -p "$BACKUP_DIR"
STAMP="$(date +%Y%m%d)"
OUT="$BACKUP_DIR/fixcon-$STAMP.sql.gz"
TMP_OUT="$OUT.partial"
TMP_SQL="$(mktemp "${TMPDIR:-/tmp}/fixcon-dump-XXXXXX.sql")"

cleanup() {
  local rc=$?
  rm -f "$TMP_SQL"
  if [[ $rc -ne 0 ]]; then rm -f "$TMP_OUT"; fi
  return $rc
}
trap cleanup EXIT
trap 'die "중단됨(signal)" 3' INT TERM

PG_DUMP="$(pick_pg_dump)"
log "START pg_dump=$PG_DUMP ($("$PG_DUMP" --version 2>/dev/null)) -> $OUT"

# 스키마 한정 덤프(public + auth 는 Supabase 관리라 제외하지 않고 public 만).
if ! "$PG_DUMP" "$DATABASE_URL" --schema=public --no-owner --no-privileges --format=plain \
      > "$TMP_SQL" 2> >(sed -E 's#://[^@]*@#://***@#g' >&2); then
  die "pg_dump 실패 — 오늘 백업 생성 안 함(기존 백업은 그대로)" 4
fi

RAW_BYTES="$(stat -c%s "$TMP_SQL")"
[[ "$RAW_BYTES" -gt 0 ]] || die "덤프가 0바이트" 5
TABLES="$(grep -c '^CREATE TABLE' "$TMP_SQL" || true)"
[[ "$TABLES" -gt 0 ]] || die "덤프에 테이블 정의가 없음(비정상)" 5

gzip -9 -c "$TMP_SQL" > "$TMP_OUT"
gzip -t "$TMP_OUT" || die "gzip 무결성 검사 실패" 6
SIZE="$(stat -c%s "$TMP_OUT")"
[[ "$SIZE" -ge "$MIN_BYTES" ]] || die "백업 파일이 너무 작음($SIZE bytes)" 7

mv -f "$TMP_OUT" "$OUT"
chmod 640 "$OUT"

# 보관 정리: 일요일 백업은 4주, 나머지는 7일
for f in "$BACKUP_DIR"/fixcon-*.sql.gz; do
  [[ -e "$f" ]] || continue
  base="$(basename "$f")"
  day="${base#fixcon-}"; day="${day%.sql.gz}"
  dow="$(date -d "$day" +%u 2>/dev/null || echo 1)" || true
  age="$(find "$f" -maxdepth 0 -mtime +0 -printf '%T@' >/dev/null 2>&1; echo $(( ( $(date +%s) - $(stat -c %Y "$f") ) / 86400 )))"
  if [[ "$dow" == "7" ]]; then
    [[ "$age" -ge "$WEEKLY_KEEP_DAYS" ]] && rm -f "$f" && log "REMOVE weekly old $base"
  else
    [[ "$age" -ge "$KEEP_DAYS" ]] && rm -f "$f" && log "REMOVE old $base"
  fi
done
find "$BACKUP_DIR" -maxdepth 1 -name '*.partial' -mtime +1 -delete 2>/dev/null || true

log "OK $OUT ($SIZE bytes gz / $RAW_BYTES bytes sql / 테이블 ${TABLES}개)"
