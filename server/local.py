"""Run the workbench with a supervised background process."""

import argparse
import multiprocessing
import os
import socket

import uvicorn

from .core import migrate
from .worker import run


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--port", type=int, default=8080)
    parser.add_argument("--host", default=os.getenv("KNOWLEDGE_WEB_HOST") or "::")
    args = parser.parse_args()
    migrate()
    context = multiprocessing.get_context("spawn")
    stop = context.Event()
    worker = context.Process(target=run, kwargs={"stop_event": stop}, name="knowledge-worker", daemon=True)
    worker.start()
    try:
        if args.host == "::" and socket.has_dualstack_ipv6():
            config = uvicorn.Config("server.main:app", host=args.host, port=args.port, access_log=False)
            with socket.create_server((args.host, args.port), family=socket.AF_INET6, dualstack_ipv6=True) as listener:
                uvicorn.Server(config).run(sockets=[listener])
        else:
            host = "0.0.0.0" if args.host == "::" and not socket.has_ipv6 else args.host
            uvicorn.run("server.main:app", host=host, port=args.port, access_log=False)
    finally:
        stop.set()
        worker.join(timeout=3)
        if worker.is_alive():
            worker.terminate()
            worker.join(timeout=3)


if __name__ == "__main__":
    multiprocessing.freeze_support()
    main()
