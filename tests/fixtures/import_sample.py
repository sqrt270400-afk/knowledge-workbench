def collect_review_titles(items):
    """Return reviews with enough information to verify their status."""
    return [item["title"] for item in items if item.get("verified_at")]
