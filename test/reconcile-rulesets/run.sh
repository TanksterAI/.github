#!/usr/bin/env bash
# out and before are read inside the eval strings passed to check.
# shellcheck disable=SC2034
# Tests for scripts/reconcile-rulesets.sh against ./fake-gh.
# Run: bash test/reconcile-rulesets/run.sh
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/../.." && pwd)
pass=0; fail=0
check() { if eval "$2"; then echo "ok   - $1"; pass=$((pass+1)); else echo "FAIL - $1"; fail=$((fail+1)); fi; }

setup() {
  FAKE_DIR=$(mktemp -d); export FAKE_DIR
  # chmod: git stores fake-gh as 100644, and PATH lookup skips a file that is
  # not executable, which would send these tests to the real gh.
  bin=$(mktemp -d); cp "$here/fake-gh" "$bin/gh"; chmod +x "$bin/gh"; export PATH="$bin:$PATH"
  cat > "$FAKE_DIR/repos.json" <<'J'
[{"full_name":"acme/one","archived":false},{"full_name":"acme/two","archived":false},
 {"full_name":"acme/three","archived":false},{"full_name":"acme/free","archived":false},
 {"full_name":"acme/old","archived":true},{"full_name":"acme/settled","archived":false}]
J
  for r in one two settled; do
    n=1; [ "$r" = settled ] && n=0
    echo "[{\"id\":10,\"name\":\"review-gate\",\"source_type\":\"Repository\"},{\"id\":11,\"name\":\"other\",\"source_type\":\"Repository\"}]" > "$FAKE_DIR/$r.list.json"
    cat > "$FAKE_DIR/$r.rs.json" <<J
{"id":10,"name":"review-gate","target":"branch","enforcement":"active","source_type":"Repository","node_id":"X",
 "bypass_actors":[{"actor_id":2740,"actor_type":"Integration","bypass_mode":"pull_request"}],
 "conditions":{"ref_name":{"exclude":[],"include":["~DEFAULT_BRANCH"]}},
 "rules":[{"type":"deletion"},
  {"type":"pull_request","parameters":{"allowed_merge_methods":["squash"],"dismiss_stale_reviews_on_push":true,"require_code_owner_review":false,"require_last_push_approval":false,"required_approving_review_count":$n,"required_review_thread_resolution":true}},
  {"type":"required_status_checks","parameters":{"do_not_enforce_on_create":false,"required_status_checks":[{"context":"CodeRabbit","integration_id":347564}],"strict_required_status_checks_policy":true}},
  {"type":"non_fast_forward"}]}
J
  done
  echo '[]' > "$FAKE_DIR/three.list.json"
  touch "$FAKE_DIR/free.forbidden"
  printf 'rulesets:\n  review_gate:\n    name: review-gate\n    required_approving_review_count: 0\n' > "$FAKE_DIR/settings.yml"
  export GITHUB_STEP_SUMMARY="$FAKE_DIR/summary.md"
}

# 1. dry run writes nothing and reports two changes
setup
out=$(bash "$root/scripts/reconcile-rulesets.sh" --org acme --mode dry-run --policy "$FAKE_DIR/settings.yml")
check "dry run exits 0" true
check "dry run makes no PUT" "[ ! -f \"$FAKE_DIR/puts.log\" ]"
check "dry run reports one and two" "echo \"\$out\" | grep -q 'would set acme/one' && echo \"\$out\" | grep -q 'would set acme/two'"
check "already-0 repo is ok" "echo \"\$out\" | grep -q 'ok        acme/settled (0)'"
check "archived repo skipped" "! echo \"\$out\" | grep -q acme/old"
check "free-plan repo is n/a, not a failure" "echo \"\$out\" | grep -q 'n/a       acme/free'"
check "repo without ruleset is absent" "echo \"\$out\" | grep -q 'absent    acme/three'"

# 2. apply changes the number and nothing else
before=$(jq -S '.rules' "$FAKE_DIR/one.rs.json")
if bash "$root/scripts/reconcile-rulesets.sh" --org acme --mode apply --policy "$FAKE_DIR/settings.yml" > "$FAKE_DIR/apply.out" 2>&1; then rc=0; else rc=$?; fi
check "apply exits 0" "[ $rc = 0 ]"
check "apply PUTs exactly one and two" "[ \"\$(sort \"$FAKE_DIR/puts.log\" | tr '\n' ' ')\" = 'one two ' ]"
check "approvals now 0" "[ \"\$(jq '.rules[] | select(.type==\"pull_request\") | .parameters.required_approving_review_count' \"$FAKE_DIR/one.rs.json\")\" = 0 ]"
check "CodeRabbit check, thread resolution, bypass untouched" "[ \"\$(jq -S '.rules | map(if .type==\"pull_request\" then del(.parameters.required_approving_review_count) else . end)' \"$FAKE_DIR/one.rs.json\")\" = \"\$(echo \"\$before\" | jq -S 'map(if .type==\"pull_request\" then del(.parameters.required_approving_review_count) else . end)')\" ] && jq -e '.bypass_actors[0].actor_id==2740' \"$FAKE_DIR/one.rs.json\" >/dev/null"
check "PUT body has only writable fields" "[ \"\$(jq -c 'keys' \"$FAKE_DIR/one.lastbody.json\")\" = '[\"bypass_actors\",\"conditions\",\"enforcement\",\"name\",\"rules\",\"target\"]' ]"
check "stale dismissal left alone when the policy does not set it" "[ \"\$(jq '.rules[] | select(.type==\"pull_request\") | .parameters.dismiss_stale_reviews_on_push' \"$FAKE_DIR/one.rs.json\")\" = true ]"

# 3. second apply is a no-op
rm -f "$FAKE_DIR/puts.log"
bash "$root/scripts/reconcile-rulesets.sh" --org acme --mode apply --policy "$FAKE_DIR/settings.yml" > /dev/null
check "idempotent: no PUT on rerun" "[ ! -f \"$FAKE_DIR/puts.log\" ]"

# 4. silently ignored write is a failure
setup
touch "$FAKE_DIR/one.ignorewrite"
if bash "$root/scripts/reconcile-rulesets.sh" --org acme --mode apply --policy "$FAKE_DIR/settings.yml" > "$FAKE_DIR/o" 2>&1; then rc=0; else rc=$?; fi
check "ignored write exits 1" "[ $rc = 1 ] && grep -q 'read back approvals=1' \"$FAKE_DIR/o\""

# 5. listing error is a failure, not a skip
setup
touch "$FAKE_DIR/two.err"
if bash "$root/scripts/reconcile-rulesets.sh" --org acme --mode dry-run --policy "$FAKE_DIR/settings.yml" > "$FAKE_DIR/o" 2>&1; then rc=0; else rc=$?; fi
check "500 on list exits 1" "[ $rc = 1 ] && grep -q 'could not list rulesets' \"$FAKE_DIR/o\""

# 5b. --repo limits the run to that one repository
setup
out=$(bash "$root/scripts/reconcile-rulesets.sh" --org acme --repo two --mode apply --policy "$FAKE_DIR/settings.yml")
check "--repo writes only that repository" "[ \"\$(cat \"$FAKE_DIR/puts.log\" | tr '\n' ' ')\" = 'two ' ]"
check "--repo reports that repository and no other" "echo \"\$out\" | grep -q 'acme/two' && ! echo \"\$out\" | grep -q 'acme/one'"
setup
out=$(bash "$root/scripts/reconcile-rulesets.sh" --org acme --repo TWO --mode dry-run --policy "$FAKE_DIR/settings.yml")
check "--repo matches the name without regard to case" "echo \"\$out\" | grep -q 'would set acme/two'"
if bash "$root/scripts/reconcile-rulesets.sh" --org acme --repo missing --mode apply --policy "$FAKE_DIR/settings.yml" > "$FAKE_DIR/o" 2>&1; then rc=0; else rc=$?; fi
check "--repo on a missing repository fails and writes nothing" "[ $rc = 1 ] && grep -q 'could not read acme/missing' \"$FAKE_DIR/o\" && [ ! -f \"$FAKE_DIR/puts.log\" ]"
echo '{"gone":{"full_name":"elsewhere/gone","archived":false,"owner":{"login":"elsewhere"}}}' > "$FAKE_DIR/moved.json"
if bash "$root/scripts/reconcile-rulesets.sh" --org acme --repo gone --mode apply --policy "$FAKE_DIR/settings.yml" > "$FAKE_DIR/o" 2>&1; then rc=0; else rc=$?; fi
check "--repo never follows a transfer out of the org" "[ $rc = 1 ] && [ ! -f \"$FAKE_DIR/puts.log\" ] && ! grep -q elsewhere/gone \"$FAKE_DIR/o\""
echo '{"stale":{"full_name":"acme/one","archived":false,"owner":{"login":"acme"}}}' > "$FAKE_DIR/moved.json"
if bash "$root/scripts/reconcile-rulesets.sh" --org acme --repo stale --mode apply --policy "$FAKE_DIR/settings.yml" > "$FAKE_DIR/o" 2>&1; then rc=0; else rc=$?; fi
check "--repo never follows a rename inside the org" "[ $rc = 1 ] && [ ! -f \"$FAKE_DIR/puts.log\" ]"
rm -f "$FAKE_DIR/moved.json"
if bash "$root/scripts/reconcile-rulesets.sh" --org acme --repo "" --mode apply --policy "$FAKE_DIR/settings.yml" > "$FAKE_DIR/o" 2>&1; then rc=0; else rc=$?; fi
check "--repo with an empty name is bad usage, never every repository" "[ $rc = 2 ] && [ ! -f \"$FAKE_DIR/puts.log\" ]"
setup
if bash "$root/scripts/reconcile-rulesets.sh" --org acme --repo old --mode apply --policy "$FAKE_DIR/settings.yml" > "$FAKE_DIR/o" 2>&1; then rc=0; else rc=$?; fi
check "--repo on an archived repository writes nothing and fails" "[ $rc = 1 ] && [ ! -f \"$FAKE_DIR/puts.log\" ]"
for bad in "../x" "a/b" "x;y"; do
  if bash "$root/scripts/reconcile-rulesets.sh" --org acme --repo "$bad" --mode apply --policy "$FAKE_DIR/settings.yml" > "$FAKE_DIR/o" 2>&1; then rc=0; else rc=$?; fi
  check "--repo '$bad' is bad usage" "[ $rc = 2 ]"
done

# 6. bad usage
setup
if bash "$root/scripts/reconcile-rulesets.sh" --org acme --mode yes --policy "$FAKE_DIR/settings.yml" > /dev/null 2>&1; then rc=0; else rc=$?; fi
check "bad mode exits 2" "[ $rc = 2 ]"
printf 'rulesets:\n  review_gate:\n    required_approving_review_count: one\n' > "$FAKE_DIR/settings.yml"
if bash "$root/scripts/reconcile-rulesets.sh" --org acme --policy "$FAKE_DIR/settings.yml" > /dev/null 2>&1; then rc=0; else rc=$?; fi
check "non-numeric policy exits 2" "[ $rc = 2 ]"

# 7. stale-review dismissal: managed only when the policy sets it
setup
printf 'rulesets:\n  review_gate:\n    name: review-gate\n    required_approving_review_count: 0\n    dismiss_stale_reviews_on_push: false\n' > "$FAKE_DIR/settings.yml"
out=$(bash "$root/scripts/reconcile-rulesets.sh" --org acme --mode dry-run --policy "$FAKE_DIR/settings.yml")
check "dry run: settled repo still has stale dismissal on, so it would change" "echo \"\$out\" | grep -q 'would set acme/settled ruleset 10: approvals 0 -> 0, stale dismissal true -> false'"
check "dry run: one reports both changes" "echo \"\$out\" | grep -q 'would set acme/one ruleset 10: approvals 1 -> 0, stale dismissal true -> false'"
check "dry run still makes no PUT" "[ ! -f \"$FAKE_DIR/puts.log\" ]"
before=$(jq -S '.rules' "$FAKE_DIR/one.rs.json")
if bash "$root/scripts/reconcile-rulesets.sh" --org acme --mode apply --policy "$FAKE_DIR/settings.yml" > "$FAKE_DIR/apply.out" 2>&1; then rc=0; else rc=$?; fi
check "apply exits 0" "[ $rc = 0 ]"
check "apply PUTs one, two and settled" "[ \"\$(sort \"$FAKE_DIR/puts.log\" | tr '\n' ' ')\" = 'one settled two ' ]"
check "stale dismissal now false" "[ \"\$(jq '.rules[] | select(.type==\"pull_request\") | .parameters.dismiss_stale_reviews_on_push' \"$FAKE_DIR/one.rs.json\")\" = false ]"
check "approvals now 0" "[ \"\$(jq '.rules[] | select(.type==\"pull_request\") | .parameters.required_approving_review_count' \"$FAKE_DIR/one.rs.json\")\" = 0 ]"
check "no other rule or parameter moved" "[ \"\$(jq -S '.rules | map(if .type==\"pull_request\" then del(.parameters.required_approving_review_count, .parameters.dismiss_stale_reviews_on_push) else . end)' \"$FAKE_DIR/one.rs.json\")\" = \"\$(echo \"\$before\" | jq -S 'map(if .type==\"pull_request\" then del(.parameters.required_approving_review_count, .parameters.dismiss_stale_reviews_on_push) else . end)')\" ]"
rm -f "$FAKE_DIR/puts.log"
bash "$root/scripts/reconcile-rulesets.sh" --org acme --mode apply --policy "$FAKE_DIR/settings.yml" > /dev/null
check "idempotent: no PUT on rerun" "[ ! -f \"$FAKE_DIR/puts.log\" ]"

# 8. a stale-dismissal value that does not move is a failure
setup
printf 'rulesets:\n  review_gate:\n    name: review-gate\n    required_approving_review_count: 0\n    dismiss_stale_reviews_on_push: false\n' > "$FAKE_DIR/settings.yml"
# settled already has 0 approvals, so only the stale-dismissal check can fail.
touch "$FAKE_DIR/settled.ignorewrite"
if bash "$root/scripts/reconcile-rulesets.sh" --org acme --mode apply --policy "$FAKE_DIR/settings.yml" > "$FAKE_DIR/o" 2>&1; then rc=0; else rc=$?; fi
check "ignored stale write exits 1" "[ $rc = 1 ] && grep -q 'stale dismissal=true' \"$FAKE_DIR/o\""

# 10. dropped checks: removed, an emptied rule goes, other checks and rules stay
drop_policy() { printf 'rulesets:\n  review_gate:\n    name: review-gate\n    required_approving_review_count: 0\n    drop_status_checks: %s\n' "$1" > "$FAKE_DIR/settings.yml"; }
# The fixtures are strict; loosen one to exercise removing an emptied rule.
loose() { jq '.rules |= map(if .type=="required_status_checks" then .parameters.strict_required_status_checks_policy=false else . end)' "$FAKE_DIR/$1.rs.json" > "$FAKE_DIR/t" && mv "$FAKE_DIR/t" "$FAKE_DIR/$1.rs.json"; }
keep_line() { printf '    keep_strict_check: {context: Tankster Cerberus Review, integration_id: 5751275}\n' >> "$FAKE_DIR/settings.yml"; }
setup
drop_policy '[CodeRabbit]'
loose one; loose settled
jq '.rules |= map(if .type=="required_status_checks" then .parameters.required_status_checks += [{"context":"image","integration_id":15368}] else . end)' "$FAKE_DIR/two.rs.json" > "$FAKE_DIR/t" && mv "$FAKE_DIR/t" "$FAKE_DIR/two.rs.json"
out=$(bash "$root/scripts/reconcile-rulesets.sh" --org acme --mode dry-run --policy "$FAKE_DIR/settings.yml")
check "dry run names the dropped check" "echo \"\$out\" | grep -q 'would set acme/settled ruleset 10: approvals 0 -> 0, drop required check CodeRabbit' && [ ! -f \"$FAKE_DIR/puts.log\" ]"
if bash "$root/scripts/reconcile-rulesets.sh" --org acme --mode apply --policy "$FAKE_DIR/settings.yml" > "$FAKE_DIR/o" 2>&1; then rc=0; else rc=$?; fi
check "drop applies and exits 0" "[ $rc = 0 ]"
check "a non-strict rule left with no check is removed" "jq -e '[.rules[].type] == [\"deletion\",\"pull_request\",\"non_fast_forward\"]' \"$FAKE_DIR/one.rs.json\" >/dev/null"
check "other required checks stay" "jq -e '[.rules[] | select(.type==\"required_status_checks\") | .parameters.required_status_checks[].context] == [\"image\"]' \"$FAKE_DIR/two.rs.json\" >/dev/null"
check "bypass and thread resolution untouched" "jq -e '.bypass_actors[0].actor_id==2740 and ([.rules[] | select(.type==\"pull_request\") | .parameters.required_review_thread_resolution] == [true])' \"$FAKE_DIR/one.rs.json\" >/dev/null"
rm -f "$FAKE_DIR/puts.log"
bash "$root/scripts/reconcile-rulesets.sh" --org acme --mode apply --policy "$FAKE_DIR/settings.yml" > /dev/null
check "idempotent: no PUT on rerun" "[ ! -f \"$FAKE_DIR/puts.log\" ]"
setup
drop_policy '[CodeRabbit]'
keep_line
if bash "$root/scripts/reconcile-rulesets.sh" --org acme --mode apply --policy "$FAKE_DIR/settings.yml" > "$FAKE_DIR/o" 2>&1; then rc=0; else rc=$?; fi
check "strict: applies" "[ $rc = 0 ]"
check "strict: the keep check takes the dropped one's place and strict stays" "jq -e '[.rules[] | select(.type==\"required_status_checks\") | [.parameters.strict_required_status_checks_policy, [.parameters.required_status_checks[] | [.context,.integration_id]]]] == [[true,[[\"Tankster Cerberus Review\",5751275]]]]' \"$FAKE_DIR/one.rs.json\" >/dev/null"
setup
drop_policy '[CodeRabbit]'
before=$(jq -S '.rules[] | select(.type=="required_status_checks")' "$FAKE_DIR/one.rs.json")
if bash "$root/scripts/reconcile-rulesets.sh" --org acme --mode apply --policy "$FAKE_DIR/settings.yml" > "$FAKE_DIR/o" 2>&1; then rc=0; else rc=$?; fi
check "strict without a keep check: the rule is left as it is and reported" "[ $rc = 1 ] && [ \"\$(jq -S '.rules[] | select(.type==\"required_status_checks\")' \"$FAKE_DIR/one.rs.json\")\" = \"\$before\" ]"
setup
drop_policy '[CodeRabbit]'
printf '    keep_strict_check: {context: CodeRabbit, integration_id: 347564}\n' >> "$FAKE_DIR/settings.yml"
if bash "$root/scripts/reconcile-rulesets.sh" --org acme --mode apply --policy "$FAKE_DIR/settings.yml" > /dev/null 2>&1; then rc=0; else rc=$?; fi
check "a dropped check cannot be the keep check" "[ $rc = 2 ] && [ ! -f \"$FAKE_DIR/puts.log\" ]"
setup
drop_policy '[CodeRabbit]'
loose settled
touch "$FAKE_DIR/settled.ignorewrite"
if bash "$root/scripts/reconcile-rulesets.sh" --org acme --mode apply --policy "$FAKE_DIR/settings.yml" > "$FAKE_DIR/o" 2>&1; then rc=0; else rc=$?; fi
check "an ignored drop exits 1" "[ $rc = 1 ] && grep -q 'still required=CodeRabbit' \"$FAKE_DIR/o\""
for bad in 'CodeRabbit' '["Tankster Cerberus Review"]' '[ci-gate]' '[""]'; do
  setup
  drop_policy "$bad"
  if bash "$root/scripts/reconcile-rulesets.sh" --org acme --mode apply --policy "$FAKE_DIR/settings.yml" > /dev/null 2>&1; then rc=0; else rc=$?; fi
  check "drop_status_checks $bad is refused and writes nothing" "[ $rc = 2 ] && [ ! -f \"$FAKE_DIR/puts.log\" ]"
done

# 9. the value must be true or false
setup
printf 'rulesets:\n  review_gate:\n    required_approving_review_count: 0\n    dismiss_stale_reviews_on_push: maybe\n' > "$FAKE_DIR/settings.yml"
if bash "$root/scripts/reconcile-rulesets.sh" --org acme --policy "$FAKE_DIR/settings.yml" > /dev/null 2>&1; then rc=0; else rc=$?; fi
check "non-boolean stale policy exits 2" "[ $rc = 2 ]"
printf 'rulesets:\n  review_gate:\n    required_approving_review_count: 0\n    dismiss_stale_reviews_on_push: ""\n' > "$FAKE_DIR/settings.yml"
if bash "$root/scripts/reconcile-rulesets.sh" --org acme --policy "$FAKE_DIR/settings.yml" > /dev/null 2>&1; then rc=0; else rc=$?; fi
check "empty stale policy is a usage error, not unmanaged" "[ $rc = 2 ]"
printf 'rulesets:\n  review_gate:\n    required_approving_review_count: 0\n    dismiss_stale_reviews_on_push: "false"\n' > "$FAKE_DIR/settings.yml"
if bash "$root/scripts/reconcile-rulesets.sh" --org acme --policy "$FAKE_DIR/settings.yml" > /dev/null 2>&1; then rc=0; else rc=$?; fi
check "quoted-string stale policy exits 2" "[ $rc = 2 ]"

echo; echo "$pass passed, $fail failed"; [ "$fail" -eq 0 ]
