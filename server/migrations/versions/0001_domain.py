"""Create the domain record store, durable job queue, and PostgreSQL vectors."""

from alembic import op
from server.core import Record, JobRecord

revision = "0001"
down_revision = None
branch_labels = None
depends_on = None


def upgrade():
    connection = op.get_bind()
    Record.__table__.create(connection)
    JobRecord.__table__.create(connection)
    if connection.dialect.name == "postgresql":
        op.execute("CREATE EXTENSION IF NOT EXISTS vector")
        op.execute("""
            CREATE TABLE knowledge_vectors (
                chunk_id varchar(64) PRIMARY KEY,
                workspace_id varchar(64) NOT NULL,
                note_id varchar(64) NOT NULL,
                version_id varchar(64) NOT NULL,
                revision text NOT NULL,
                embedding vector(384) NOT NULL
            )
        """)
        op.execute("CREATE INDEX ix_vector_space_version ON knowledge_vectors (workspace_id, note_id, version_id)")


def downgrade():
    connection = op.get_bind()
    if connection.dialect.name == "postgresql":
        op.execute("DROP TABLE knowledge_vectors")
    JobRecord.__table__.drop(connection)
    Record.__table__.drop(connection)
