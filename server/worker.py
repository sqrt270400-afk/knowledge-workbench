"""Claim and process local jobs with a persistent lease and exponential retry."""

import argparse
import logging
import time

from fastapi import HTTPException
from sqlalchemy import and_, or_, select

from . import core as c

logger = logging.getLogger("knowledge.worker")
LEASE_SECONDS = 600
MAX_ATTEMPTS = 4
HEALTH_POLL_SECONDS = 300


def claim():
    with c.SessionLocal.begin() as db:
        c.begin_write(db)
        moment = c.now()
        query = select(c.JobRecord).where(or_(
            and_(c.JobRecord.status == "queued", c.JobRecord.available_at <= moment),
            and_(c.JobRecord.status == "processing", c.JobRecord.lease_until <= moment),
        )).order_by(c.JobRecord.available_at, c.JobRecord.id).limit(1)
        if c.engine.dialect.name == "postgresql":
            query = query.with_for_update(skip_locked=True)
        record = db.scalar(query)
        if record is None:
            return None
        job = {**record.data, "status": "processing", "lease_until": c.after(LEASE_SECONDS),
               "lease_token": c.new_id(), "attempts": record.data["attempts"] + 1, "updated_at": moment}
        c.put(db, "job", job)
        if job["job_type"] == "import":
            item = c.row(db, "import", job["payload"]["import_id"], job["workspace_id"])
            if item and item.get("status") != "completed":
                c.put(db, "import", {**item, "status": "processing", "updated_at": moment})
        return job


def fail(job, reason, retry=False):
    with c.SessionLocal.begin() as db:
        c.begin_write(db)
        c.lock(db, f"job:{job['id']}")
        current = c.row(db, "job", job["id"])
        if not current or current.get("lease_token") != job["lease_token"]:
            return
        retry = retry and current["attempts"] < MAX_ATTEMPTS
        c.put(db, "job", {**current, "status": "queued" if retry else "failed",
                          "next_run_at": c.after(min(90, 2 ** current["attempts"])), "lease_until": None,
                          "lease_token": None, "error": reason, "updated_at": c.now()})
        if current["job_type"] == "import":
            item = c.row(db, "import", current["payload"]["import_id"], current["workspace_id"])
            if item and item.get("status") != "completed":
                c.put(db, "import", {**item, "status": "queued" if retry else "failed", "error": reason,
                                      "updated_at": c.now()})
        if current["job_type"] == "index" and not retry:
            note_id = current["payload"]["note_id"]
            c.lock(db, f"note:{note_id}")
            note = c.row(db, "note", note_id, current["workspace_id"])
            if note and note["current_version_id"] == current["payload"]["version_id"]:
                c.put(db, "note", {**note, "index_status": "failed"})


def process(job):
    from .capture import import_job, prepare_import
    from .knowledge import health_check_job, index_job

    handler = {"import": import_job, "index": index_job, "health": health_check_job}.get(job["job_type"])
    try:
        if not handler:
            raise c.JobFailure("此版本不支持该任务类型")
        prepared = None
        if job["job_type"] == "import":
            with c.SessionLocal() as read_db:
                prepared = prepare_import(read_db, job)
        with c.SessionLocal.begin() as db:
            c.begin_write(db)
            c.lock(db, f"job:{job['id']}")
            current = c.row(db, "job", job["id"])
            if not current or current.get("lease_token") != job["lease_token"]:
                return
            result = import_job(db, job, prepared) if job["job_type"] == "import" else handler(db, job)
            c.put(db, "job", {**current, "status": "completed", "result": result,
                              "lease_until": None, "lease_token": None, "error": None, "updated_at": c.now()})
    except c.JobFailure as exc:
        fail(job, str(exc), exc.retry)
    except HTTPException as exc:
        reason = exc.detail if isinstance(exc.detail, str) else "任务输入无效"
        fail(job, reason, exc.status_code >= 500)
    except Exception as exc:
        logger.error("job=%s type=%s error=%s", job["id"], job["job_type"], type(exc).__name__)
        fail(job, "处理任务时遇到内部错误，可从任务列表重试", retry=True)


def run(once=False, stop_event=None):
    from .knowledge import schedule_health_checks

    next_health_poll = 0.0
    while stop_event is None or not stop_event.is_set():
        if time.monotonic() >= next_health_poll:
            with c.SessionLocal.begin() as db:
                c.begin_write(db)
                schedule_health_checks(db)
            next_health_poll = time.monotonic() + HEALTH_POLL_SECONDS
        job = claim()
        if job:
            process(job)
        elif once:
            return
        else:
            time.sleep(0.7)


if __name__ == "__main__":
    logging.basicConfig(level=logging.INFO, format="%(levelname)s %(message)s")
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--once", action="store_true", help="处理已到执行时间的任务后退出")
    args = parser.parse_args()
    run(args.once)


