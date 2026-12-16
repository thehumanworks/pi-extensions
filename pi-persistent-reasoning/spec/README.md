# Portable completion protocol

`Completion.tla` models one submission. OpenAI's native controller is opaque. For native turns the model checks that no portable check is issued. For portable turns a direct reply, a blocker, an ordinary action, and a focused check are distinct choices. Choosing to check reserves the opportunity **before** awaiting advice. The result goes back through the ordinary tool loop. The model can still discover a gap, take action or finish. A decision cannot execute an action.

## Run from pi-persistent-reasoning

```sh
nix flake check -L
nix develop -c bash spec/check.sh
nix develop -c bash -c 'cd .. && npm ci --ignore-scripts'
nix develop -c bash test/matrix.sh
```

The lock pins nixpkgs. Nix checks both npm tarball hashes, the extension loader and both CLI versions. The matrix runs the repository's tests with each pinned CLI, fresh temporary Pi profiles, synthetic credentials and intercepted provider requests. Pi 1.4.0 uses a model overlay for Astra. Pi 1.10.0 uses its own catalog. The TypeScript check targets the minimum SDK in the workspace lock. No global npm install, VM, host login or API key is needed. This checks a user-space CLI and provider protocol on the same OS. Separate stores and per-test profiles suffice for version isolation. A VM would only be needed for a guest operating system boundary.

The checker generates a temporary module with 118 assertions from the production TypeScript. These cover all nine gate transitions, eight classifier availability sets, and all 101 integer percentages at the default threshold. TLC checks each assertion against the independent operators before exploring the state space. The classifier registry is synthetic and the model is offline.

## What TLC checks

- `Safe` checks one answer at most, no admission after expiry, no concurrent or repeated check without new evidence, the local route restriction, and the default model order across all eight availability sets. An explicitly pinned classifier has a singleton set. Self-assessment has the empty set.
- `NoRenewal` checks that the remaining time never grows.
- `Terminal` prevents a delivered answer, blocker, cancellation or expiry from starting another inference in this task.
- `EventuallySettles` assumes advancing time and eventual host settlement (weak fairness). Three abstract ticks represent time before, near and at expiry. Arbitrarily many ordinary actions can happen between ticks. Expiry stops new work. An in-flight provider or tool still has to return or honor cancellation.

The check is exhaustive over this finite abstraction. It does not prove model judgment, the content of evidence, the availability of a provider, or wall-clock latency. The implementation tests exercise those boundaries separately. To test the checker itself, remove the open-gate guard on `Check` in a disposable copy. TLC should report a counterexample with a second check before new evidence.
