# Defensible Action Record

The audit record of an agent's run, as a language-neutral JSON Schema (draft 2020-12):
[`defensible-action-record.v1.schema.json`](defensible-action-record.v1.schema.json).
It assumes no programming language, orchestration engine or store. This folder defines the shape
only: nothing here writes, signs or keeps records.

Records hold references and SHA-256 digests, never raw content or personal data. The schema refuses
unknown properties and limits the shape of identifiers, but it cannot tell whether a reference
itself names a person: the producer must use opaque ones. What a reference points to has to be
kept elsewhere for a run to be replayed.

## Rules a consumer must check

JSON Schema cannot compare one value with another. A consumer that relies on a record also checks:

- each signature verifies, with a key that belongs to `approval.signer`, and `signer` is a human;
- what `signed_sha256` covers includes `action`. The canonical form that is signed is not yet decided;
- `decided_at` is not after `deadline`: a late decision approves nothing;
- an action runs only when `decision` is `approved`, within `permission_tier`.

## Versions

`schema_version` is `1`, and the file name carries it. A change that would refuse a record that was
valid, or change what a field means, is a new file and a new version. Old schema files stay, so that
old records can still be read.

## Tests

```sh
npm ci --ignore-scripts
npm test
```

The examples under [`test/fixtures`](test/fixtures) are invented. Their signature values are not
signatures. [`expected-errors.json`](test/fixtures/expected-errors.json) states why each invalid one
is refused.
