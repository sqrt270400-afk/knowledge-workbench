"""Apply the configured database schema revisions."""

from .core import migrate

if __name__ == "__main__":
    migrate()
