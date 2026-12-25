#!/usr/bin/env python3
"""Let the job's steps write to the services' volumes: volumes.py <directory>...

start.py runs it as root. Fargate makes a volume that belongs to root, with mode
755, or gives it the owner and mode of an image that declares its path with
VOLUME. Only the first kind is opened, and only its top directory. A volume with
another owner or mode was set by an image or a service, which may insist on it, as
Postgres does.
"""
import os
import sys

for path in sys.argv[1:]:
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    # The services may be starting right now, so nothing goes between these two.
    top = os.fstat(fd)
    if (top.st_uid, top.st_gid, top.st_mode & 0o7777) == (os.geteuid(), os.getegid(), 0o755):
        os.fchmod(fd, 0o777)
    os.close(fd)
