from gatelane_sdk import canary_bucket, choose_variant

# Same vectors as tests/integration/canary-split.test.ts (JS SDK and Worker).
VECTORS = {"user-1": 8943, "user-2": 9509, "abc": 9764, "session-42": 3258}


def test_bucket_matches_js_sdk_and_worker():
    for key, bucket in VECTORS.items():
        assert canary_bucket("canary-test", key) == bucket


def test_choose_variant_follows_share_and_state():
    assert choose_variant("canary-test", 33, "session-42") == "candidate"
    assert choose_variant("canary-test", 32, "session-42") == "baseline"
    assert choose_variant("canary-test", 100, "abc", state="rolled_back") == "baseline"
    assert choose_variant("canary-test", 0, "abc", state="promoted") == "candidate"
    share = sum(choose_variant("c1", 10, f"u{i}") == "candidate" for i in range(2000)) / 2000
    assert 0.08 < share < 0.12
