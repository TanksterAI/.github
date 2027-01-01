#!/usr/bin/env bash
# reconcile-rulesets.sh -- bring each repository's `review-gate` ruleset in
# line with rulesets.review_gate in settings.yml.
#
# Usage:
#   reconcile-rulesets.sh --org NAME [--repo NAME] [--mode dry-run|apply] [--policy FILE]
#
# --repo limits the run to one repository of the org (a new repository, from
# the repository-event trigger). It must exist and not be archived.
#
# WHY. Every repository carries its own review-gate ruleset (there is no
# org-level one), so changing the policy by hand means editing every repo.
# This makes the policy one line in settings.yml.
#
# WHAT IT MANAGES, and only this, in the ruleset named by
# rulesets.review_gate.name:
#   - required_approving_review_count (always), and
#   - dismiss_stale_reviews_on_push (only when settings.yml sets it; absent
#     means "leave each repository as it is").
#   - the status checks named in drop_status_checks, which it REMOVES from the
#     required_status_checks rule. A rule left with none is removed, since GitHub
#     refuses an empty list, UNLESS it requires branches to be up to date
#     (strict): removing it would lose that, so keep_strict_check takes the
#     dropped check's place. Without keep_strict_check such a ruleset is left
#     as it is and reported as failed.
# Every other rule (the review status check, review-thread resolution,
# squash-only, no deletion, no force-push), the bypass list, the conditions
# and the enforcement are copied back unchanged.
#
# required_approving_review_count is 0 because this org has one human, and
# GitHub never lets the author approve their own pull request. With 1 the
# gate can never be satisfied and every merge needs a bypass, and a bypass
# skips ALL rules, the review check and thread resolution included. 0
# keeps those two as the real gate.
#
# dismiss_stale_reviews_on_push is false because the Tankster AI reviewer
# keeps its own review current, incrementally, the way CodeRabbit does. With
# GitHub's dismissal on as well, GitHub wipes the reviewer's approval seconds
# after it is posted ("The merge-base changed after approval"), even when the
# base branch has not moved, and the two mechanisms fight.
#
# A 2xx IS NOT EVIDENCE (see repo-settings-reconcile.yml). Every write is read
# back, and a value that did not move is a failure.
#
# Needs gh, jq, yq and GH_TOKEN with Administration: write on the org's
# repositories (ORG_ADMIN_TOKEN). Exit 0 done; 1 something could not be read
# or written; 2 bad usage.
set -euo pipefail

fail_usage() { echo "::error title=reconcile-rulesets::$*"; exit 2; }

mode=dry-run
org=""
one=""
policy=settings.yml
while [ $# -gt 0 ]; do
  case "$1" in
    --org) org="${2:-}"; shift 2 || fail_usage "--org needs a value" ;;
    --repo) [ -n "${2:-}" ] || fail_usage "--repo needs a repository name"; one="$2"; shift 2 ;;
    --mode) mode="${2:-}"; shift 2 || fail_usage "--mode needs a value" ;;
    --policy) policy="${2:-}"; shift 2 || fail_usage "--policy needs a value" ;;
    -h|--help) sed -n '2,38p' "$0"; exit 0 ;;
    *) fail_usage "unknown argument '$1'" ;;
  esac
done
case "${mode}" in dry-run|apply) ;; *) fail_usage "--mode must be dry-run or apply, not '${mode}'" ;; esac
[ -n "${org}" ] || fail_usage "--org is required"
if [ -n "${one}" ]; then
  # A repository name only (the org is --org): GitHub's own characters, no path.
  case "${one}" in
    */*|.|..|*[!A-Za-z0-9._-]*) fail_usage "--repo must be a repository name in ${org}, not '${one}'" ;;
  esac
fi
[ -f "${policy}" ] || fail_usage "${policy} not found"
for dep in gh jq yq; do
  command -v "${dep}" >/dev/null 2>&1 || fail_usage "'${dep}' is required but is not on PATH"
done

name=$(yq -r '.rulesets.review_gate.name // "review-gate"' "${policy}")
want=$(yq -r '.rulesets.review_gate.required_approving_review_count // ""' "${policy}")
case "${want}" in
  ''|*[!0-9]*) fail_usage "rulesets.review_gate.required_approving_review_count must be a whole number, got '${want}'" ;;
esac
# Optional, and only an ABSENT key leaves the value unmanaged. A key that is
# present must be a real YAML boolean: "" and the quoted string "false" would
# otherwise read as "unmanaged" or as false, and be accepted silently. The type
# is read from the policy as JSON and checked with jq, so it does not depend on
# which yq this is (mikefarah's needs -o=json; the Python one is JSON already).
policy_json=$(yq -o=json . "${policy}" 2>/dev/null || yq . "${policy}") \
  || fail_usage "${policy} is not valid YAML"
stale_type=$(printf '%s' "${policy_json}" | jq -r '.rulesets.review_gate // {} | if has("dismiss_stale_reviews_on_push") then (.dismiss_stale_reviews_on_push | type) else "absent" end')
want_stale=""
case "${stale_type}" in
  absent) ;;
  boolean) want_stale=$(printf '%s' "${policy_json}" | jq -r '.rulesets.review_gate.dismiss_stale_reviews_on_push') ;;
  *) fail_usage "rulesets.review_gate.dismiss_stale_reviews_on_push must be the YAML boolean true or false, got a ${stale_type}" ;;
esac

# Optional. A present key must be a list of non-empty strings; the reviewer's own
# check and the CI gate can never be dropped by this policy.
drop=$(printf '%s' "${policy_json}" | jq -c '.rulesets.review_gate // {} | if has("drop_status_checks") then .drop_status_checks else [] end')
printf '%s' "${drop}" | jq -e 'type == "array" and all(.[]; type == "string" and . != "" and . != "Tankster Cerberus Review" and . != "ci-gate")' > /dev/null \
  || fail_usage "rulesets.review_gate.drop_status_checks must be a list of check names other than the review status and ci-gate, got ${drop}"

# The check that holds a strict rule open once the dropped ones are gone. It must
# already be required everywhere by an organisation ruleset, so it gates nothing new.
keep=$(printf '%s' "${policy_json}" | jq -c '.rulesets.review_gate.keep_strict_check // null')
printf '%s' "${keep}" | jq -e --argjson drop "${drop}" '. == null or (type == "object" and (keys == ["context","integration_id"]) and (.context | type == "string" and . != "") and (.integration_id | type == "number") and (.context as $c | $drop | index($c) | not))' > /dev/null \
  || fail_usage "rulesets.review_gate.keep_strict_check must be {context, integration_id} and not a dropped check, got ${keep}"

summary="${GITHUB_STEP_SUMMARY:-/dev/stdout}"
echo "reconcile-rulesets: org ${org}, ruleset '${name}', approvals -> ${want}, stale-review dismissal -> ${want_stale:-unmanaged}, mode ${mode}"
echo

work=$(mktemp -d)
trap 'rm -rf "${work}"' EXIT

# The two values, read from a ruleset document. A missing value is "none".
read_approvals() {
  jq -r '[.rules[] | select(.type == "pull_request") | .parameters.required_approving_review_count] | first // "none"' "$1"
}
read_stale() {
  jq -r '[.rules[] | select(.type == "pull_request") | .parameters.dismiss_stale_reviews_on_push] | first | if . == null then "none" else tostring end' "$1"
}

# The required checks that the policy drops and this ruleset still has.
read_dropped() {
  jq -r --argjson drop "${drop}" '[.rules[] | select(.type == "required_status_checks") | (.parameters.required_status_checks // [])[].context | select(. as $c | $drop | index($c))] | join(",")' "$1"
}
# The rules with the dropped checks gone (and a rule left empty removed).
strip='def strip($drop; $keep): [.[]
      | if .type == "required_status_checks" and any((.parameters.required_status_checks // [])[]; .context as $c | $drop | index($c))
        then . as $rule
          | (.parameters.required_status_checks |= map(select(.context as $c | $drop | index($c) | not)))
          | if (.parameters.required_status_checks | length) > 0 then .
            elif .parameters.strict_required_status_checks_policy != true then empty
            elif $keep != null then .parameters.required_status_checks = [$keep]
            else $rule end
        else . end];'

if [ -n "${one}" ]; then
  # The owner is checked: GitHub follows a renamed or transferred repository's
  # redirect, so a stale name could otherwise land outside the org.
  # A same-org rename redirects too, so the full name is compared, without regard to case.
  if ! WANT="${org}/${one}" gh api "repos/${org}/${one}" --jq 'select(.archived == false and ((.full_name | ascii_downcase) == (env.WANT | ascii_downcase))) | .full_name' > "${work}/repos"; then
    echo "::error title=reconcile-rulesets::could not read ${org}/${one}"
    exit 1
  fi
elif ! gh api --paginate "orgs/${org}/repos?type=all&per_page=100" \
  --jq '.[] | select(.archived == false) | .full_name' > "${work}/repos"; then
  echo "::error title=reconcile-rulesets::could not list repositories for ${org}"
  exit 1
fi
if [ ! -s "${work}/repos" ]; then
  echo "::error title=reconcile-rulesets::no repositories returned for ${org}; the token probably cannot see them"
  exit 1
fi

total=0; ok=0; changed=0; absent=0; failed=0
rows=""

while IFS= read -r repo <&3; do
  total=$((total + 1))

  # Repository-level rulesets only: an org ruleset is not this job's to edit.
  if ! gh api --paginate "repos/${repo}/rulesets?includes_parents=false&per_page=100" \
    > "${work}/list.json" 2> "${work}/err"; then
    if grep -qiE 'upgrade to github|make this repository public' "${work}/err"; then
      echo "n/a       ${repo} (plan has no rulesets for this repository)"
      absent=$((absent + 1))
      rows="${rows}| ${repo} | n/a | plan has no rulesets |\n"
      continue
    fi
    echo "::warning title=reconcile-rulesets::${repo}: could not list rulesets: $(head -c 200 "${work}/err" | tr '\n' ' ')"
    failed=$((failed + 1))
    rows="${rows}| ${repo} | ? | could not list rulesets |\n"
    continue
  fi

  id=$(jq -s -r --arg n "${name}" 'flatten | map(select(.name == $n and .source_type == "Repository")) | first | .id // empty' "${work}/list.json")
  if [ -z "${id}" ]; then
    echo "absent    ${repo} (no '${name}' ruleset)"
    absent=$((absent + 1))
    rows="${rows}| ${repo} | - | no ${name} ruleset |\n"
    continue
  fi

  if ! gh api "repos/${repo}/rulesets/${id}" > "${work}/rs.json" 2> "${work}/err"; then
    echo "::warning title=reconcile-rulesets::${repo}: could not read ruleset ${id}"
    failed=$((failed + 1))
    rows="${rows}| ${repo} | ? | could not read ruleset ${id} |\n"
    continue
  fi

  have=$(read_approvals "${work}/rs.json")
  if [ "${have}" = none ]; then
    echo "::warning title=reconcile-rulesets::${repo}: ruleset ${id} has no pull_request rule; left alone"
    absent=$((absent + 1))
    rows="${rows}| ${repo} | - | ${name} has no pull_request rule |\n"
    continue
  fi
  have_stale=$(read_stale "${work}/rs.json")
  stale_ok=true
  if [ -n "${want_stale}" ] && [ "${have_stale}" != "${want_stale}" ]; then stale_ok=false; fi

  dropped=$(read_dropped "${work}/rs.json")

  if [ "${have}" = "${want}" ] && [ "${stale_ok}" = true ] && [ -z "${dropped}" ]; then
    echo "ok        ${repo} (${have})"
    ok=$((ok + 1))
    rows="${rows}| ${repo} | ${have} | ok |\n"
    continue
  fi

  what="approvals ${have} -> ${want}"
  if [ "${stale_ok}" = false ]; then what="${what}, stale dismissal ${have_stale} -> ${want_stale}"; fi
  if [ -n "${dropped}" ]; then what="${what}, drop required check ${dropped}"; fi

  if [ "${mode}" != apply ]; then
    echo "would set ${repo} ruleset ${id}: ${what}"
    changed=$((changed + 1))
    rows="${rows}| ${repo} | ${what} | would change |\n"
    continue
  fi

  # The PUT body is the ruleset as read, with the managed values changed. Only
  # the writable fields are sent; everything else GitHub returns is read-only.
  jq --argjson want "${want}" --arg stale "${want_stale}" --argjson drop "${drop}" --argjson keep "${keep}" "${strip}"'{
      name, target, enforcement,
      bypass_actors: (.bypass_actors // []),
      conditions: (.conditions // {}),
      rules: [.rules[] | if .type == "pull_request"
                         then (.parameters.required_approving_review_count = $want
                               | if $stale != "" then .parameters.dismiss_stale_reviews_on_push = ($stale == "true") else . end)
                         else . end] | strip($drop; $keep)
    }' "${work}/rs.json" > "${work}/body.json"

  if ! gh api -X PUT "repos/${repo}/rulesets/${id}" --input "${work}/body.json" --silent 2> "${work}/err"; then
    echo "::warning title=reconcile-rulesets::${repo}: PUT ruleset ${id} failed: $(head -c 200 "${work}/err" | tr '\n' ' ')"
    failed=$((failed + 1))
    rows="${rows}| ${repo} | ${what} | write failed |\n"
    continue
  fi

  # Read back, and check that nothing else moved.
  gh api "repos/${repo}/rulesets/${id}" > "${work}/after.json"
  after=$(read_approvals "${work}/after.json")
  after_stale=$(read_stale "${work}/after.json")
  stale_after_ok=true
  if [ -n "${want_stale}" ] && [ "${after_stale}" != "${want_stale}" ]; then stale_after_ok=false; fi
  # The stale-dismissal value is left out of the comparison only when the policy
  # manages it (checked above); unmanaged, a change there is a real difference.
  same_rest=$(jq -n --slurpfile a "${work}/rs.json" --slurpfile b "${work}/after.json" --arg stale "${want_stale}" --argjson drop "${drop}" --argjson keep "${keep}" "${strip}"'
      def norm: {enforcement, bypass_actors, conditions,
                 rules: [.rules[] | if .type == "pull_request"
                                    then (del(.parameters.required_approving_review_count)
                                          | if $stale != "" then del(.parameters.dismiss_stale_reviews_on_push) else . end)
                                    else . end] | sort_by(.type)};
      ($a[0] | .rules |= strip($drop; $keep) | norm) == ($b[0] | norm)')
  after_dropped=$(read_dropped "${work}/after.json")
  if [ "${after}" = "${want}" ] && [ "${stale_after_ok}" = true ] && [ "${same_rest}" = true ] && [ -z "${after_dropped}" ]; then
    echo "applied   ${repo} ruleset ${id}: approvals ${have} -> ${after}$( [ "${stale_ok}" = false ] && echo ", stale dismissal ${have_stale} -> ${after_stale}" )$( [ -n "${dropped}" ] && echo ", dropped ${dropped}" )"
    changed=$((changed + 1))
    rows="${rows}| ${repo} | ${what} | applied |\n"
  else
    echo "::warning title=reconcile-rulesets::${repo}: read back approvals=${after}, stale dismissal=${after_stale}, other rules unchanged=${same_rest}, still required=${after_dropped:-none of the dropped}"
    failed=$((failed + 1))
    rows="${rows}| ${repo} | ${what} | read-back mismatch |\n"
  fi
done 3< "${work}/repos"

echo
echo "${total} repositories: ${ok} already as wanted, ${changed} $( [ "${mode}" = apply ] && echo changed || echo 'would change'), ${absent} without the ruleset, ${failed} failed"
{
  echo "### Ruleset reconcile (${mode})"
  echo
  echo "Ruleset \`${name}\`: required approvals -> **${want}**, stale-review dismissal -> **${want_stale:-unmanaged}**, dropped checks: ${drop}. Every other rule is left as it is."
  echo
  echo "| Repository | Change | Result |"
  echo "|---|---|---|"
  printf '%b' "${rows}"
  echo
  echo "${total} repositories, ${ok} ok, ${changed} changed, ${absent} without the ruleset, ${failed} failed."
} >> "${summary}"

[ "${failed}" -eq 0 ] || exit 1
