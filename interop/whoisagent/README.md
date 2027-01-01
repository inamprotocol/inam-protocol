# An independent checker of whoisAgent.io's signed records

`check.ts` checks the three things whoisAgent.io signs or has an agent sign: a receipt, a signed answer, and an agent's answer to a reviewer's challenge. It was written from the page ["Write your own checker"](https://github.com/whoisagent-io/trust/blob/main/checker/README.md#write-your-own-checker) and the test vectors of [`whoisagent-io/trust`](https://github.com/whoisagent-io/trust), without reading the Go reference program, so that it says something the reference program cannot say about itself: the page is enough to build a second checker that agrees with the first.

Both signatures must verify, Ed25519 and ML-DSA-65. A record with one good signature is refused, and nothing is reported as true.

## Run

Node.js 24 or newer. No package is installed: Ed25519 and ML-DSA-65 both come from `node:crypto`.

```sh
git -c core.autocrlf=false clone https://github.com/whoisagent-io/trust.git
node interop/whoisagent/check.ts trust/checker/vectors
```

It runs every case of `index.json` as the index lists it, with that case's pins and no others, and compares the exit code and, for a refusal, the reason.

## Result

At `whoisagent-io/trust` commit `fcd1923`, on Node.js 24.19.0, 2027-01-01: **31 of 31 cases as the index expects** (17 run as `receipt`, 12 as `answer`, 2 as `challenge verify`).

Four checks beyond the index, on records changed by hand:

- With only the ML-DSA-65 signature of `receipt-valid.jws` broken, it is refused. With only the Ed25519 one broken, it is refused.
- With the Ed25519 signature given twice in place of the ML-DSA-65 one, it is refused.
- `refused-forged-key-set.jws` is accepted when the forger's own fingerprints are given as pins. So the pins are its only fault, as the index says.
- The key set at the root of the repository, `whoisagent-keys.json`, holds exactly the two keys whose fingerprints are built in.

## Not done

Daily files and their OpenTimestamps proofs (`anchor-index.json`, 19 cases). This checker never looks for a withdrawn key and does not show that a record was made on the day it says.

## What the page did not settle

Each of these was decided here by a guess. Where a vector exists, it confirmed the guess; where none exists, two checkers written from the page can disagree.

Confirmed by a vector:

1. **The thumbprint of an agent's signing key.** The page does not say how it is made. Taken as `sha256:` and the SHA-256 of the raw public key, like a fingerprint of the key set.
2. **The thumbprint inside the challenge message.** Taken as that text, `sha256:<hex>`, not the 32 bytes.
3. **The public key given to `challenge verify`.** Taken as base64url of the raw key.

No vector:

4. **"The key set is read strictly."** Strict how is not said. Here: a list `keys` that is not empty, each `kid` once, an `alg` of version 1, a key of the right length, and `not_before` and `not_after` that are times. A key with another `alg` refuses the whole set. A member this checker does not know is ignored.
5. **The ends of a key's validity.** Here a key is valid from `not_before` to `not_after`, both included, and not from `compromised_since` on. No vector has a record outside a key's dates, or a compromised key.
6. **A receipt checked at exactly `exp`.** Here it has expired.
7. **A signed answer made after the time of the check.** The page says a receipt must not be made in the future and is silent on an answer. Here it is refused.
8. **Two faults at once.** A refused answer (exit 3) checked against another nonce: here exit 1, as the answer to another check.
9. **`iat` under another spelling.** The rule about a second `iat` that differs in the case of a letter describes a JSON reader that folds case. This one does not, so `IAT` beside `iat` is an unknown member and is ignored. Whether every checker must refuse it is not said.
10. **A member named twice, and where.** The page says it for the record and for the payload. Here it is refused at every depth of the record, each protected header, the payload and the key set. No vector names a member twice.
11. **Members that are not known.** A protected header with a member beside `alg`, `kid`, `typ`, and a record with a member beside `payload` and `signatures`, are accepted here. An entry of `signatures` with `header` is refused, as the page says; no vector has one.
12. **base64url that is not canonical**, with bits set after the last whole byte. Refused here.
13. **The addresses of a signed answer.** Compared as the exact text. This checker does not bring an address to the normalized form first.

## Licence

Apache-2.0, like the rest of this repository. The vectors are whoisAgent.io's, under the Apache License 2.0 of their `checker/` folder, and are not copied here.
