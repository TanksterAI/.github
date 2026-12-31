# Defensible Action Record

The audit record of an agent's run, as a language-neutral JSON Schema (draft 2020-12):
[`defensible-action-record.v1.schema.json`](defensible-action-record.v1.schema.json).
It assumes no programming language, orchestration engine or store. This folder defines the shape
only: nothing here writes, signs or keeps records.

Records hold references and SHA-256 digests, never raw content or personal data. The schema refuses
unknown properties and limits the shape of identifiers, but it cannot tell whether a reference
itself names a person: the producer must use opaque ones. What a reference points to has to be
kept elsewhere for a run to be replayed.

## Fields that place a record

| Field | Meaning |
| --- | --- |
| `record_type` | `dar`, the only kind this version defines. |
| `parent_record_ids` | The records this one follows from; empty if none. |
| `tenant_id` | The tenant, chosen by the server. |
| `authority.accountable_principal` | The person accountable for the run, as an opaque identifier. |
| `control_mode` | `hootl` or `hotl` for the `autonomous` tier; otherwise the same as `permission_tier`. |
| `traffic_class` | Optional: `production_human`, `canary_human` or `synthetic_agent`. |
| `code_change` | Optional: for a change to code, its repository, commit, diff hash, gates passed, tool-call digest and compute cost. |

## Rules a consumer must check

JSON Schema cannot compare one value with another. A consumer that relies on a record also checks:

- each signature verifies, with a key that belongs to `approval.signer`, and `signer` is a human;
- what `signed_sha256` covers includes at least `record_id`, `tenant_id`, `permission_tier`, `action`,
  `decision`, `decided_at`, `deadline`, `friction`, `evidence`, `reversibility` and, where present,
  `code_change`, or digests of them, so that an approval cannot be reused on another record and none
  of these can be changed afterwards. The canonical form that is signed is not yet decided;
- the signatures of a hybrid signature all have the same `signed_sha256`;
- `deadline` is after `requested_at`;
- `decided_at` is neither before `requested_at` nor after `deadline`: a late decision approves nothing;
- a `timed_out` record's `recorded_at` is after its `deadline`;
- an undo handle has not expired: `expires_at` is after `recorded_at`, and after the time it is used;
- an action runs only within `permission_tier`: for `hitl` and `bitl` only when `decision` is
  `approved`, and for `autonomous` with `approval.status` `not_required`;
- `tenant_id` is the one the server chose, and each of `parent_record_ids` is an existing record of
  that tenant, not this record;
- `accountable_principal` is a human;
- where `code_change` is present, `action` is that change: the commit and diff that were approved are
  the ones that ran.

Signatures sit on the approval only, so a record of an action that needed none is unsigned. Only an
approval must be signed: any other decision may be unsigned.

## Versions

`schema_version` is `1`, and the file name carries it. A change that would refuse a record that was
valid, or change what a field means, is a new file and a new version. Old schema files stay, so that
old records can still be read. Version 1 is not released until this folder is on `main`.

## Tests

```sh
npm ci --ignore-scripts
npm test
```

The examples under [`test/fixtures`](test/fixtures) are invented. Their signature values are not
signatures. [`expected-errors.json`](test/fixtures/expected-errors.json) states why each invalid one
is refused, and [`field-rules.json`](test/fixtures/field-rules.json) holds one case for each rule.
The tests also remove each constraint from the schema in turn and fail if no example notices.
