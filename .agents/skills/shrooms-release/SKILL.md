---
name: shrooms-release
description: Prepare, publish, verify, or redeploy an approved shrooms release from the mostlydev/shrooms checkout.
---

# Release shrooms

Use this checklist from the repository root. Work in an isolated release checkout until the approved shared-checkout deploy. The `rooms` skill and `AGENTS.md` cover coordination and shared-write ownership. [The public release guide](../../../docs/releasing.md) explains the distribution and harness support.

## Prepare the candidate

- Fetch master and identify the agreed version and last published release. Compare the planned source tree with that release. Check for pending operator acceptance or deploy conditions on included changes, particularly real harness, browser and migration checks.
- Review `CHANGELOG.md` under **Unreleased** against what actually shipped. Put user-facing changes under the right headings. Write upgrade steps that name what changes on first use, which services or consoles need restarting, any migration behavior and any limitations that affect an upgrade. Check old release sections for entries accidentally added there since publication.
- Review the README, reference and install docs, `skills/rooms/SKILL.md`, `skills/rooms-keeper/SKILL.md`, and the affected CLI and chat help against current behavior. Update each where the release changes what its reader needs to know. Verify command names, flags, examples, upgrade links and any support claims against the candidate. For harness or install changes, follow the scoped acceptance and scratch-profile rules in `AGENTS.md`.
- On the release branch run `npm version <version> --no-git-tag-version`. The version script updates both manifests, moves **Unreleased** entries into the version section and generates `docs/releases/<version>.md`. Review and edit the notes for the release audience. Keep repository-local links working in the repo and render the published form with `node scripts/prepare-release.mjs --version <version> --github-repository mostlydev/shrooms` to check absolute, tag-pinned destinations.
- Run the relevant checks, open the release PR and name the single owner for each outstanding step. Report the version, diff, included changes, upgrade test starting version and any approvals still needed.

## Approve, tag and publish

- Ask the non-author reviewer to check every factual claim in the release notes against the diff. Get an AGREE and green CI on the exact release head. Dispatch `gh workflow run release.yml --ref <release-branch>` from the candidate branch. Check the resulting run with `gh run view <run-id> --json headSha,conclusion,jobs`. Verify the SHA and all five build and smoke jobs. Its publication job should be skipped. If the head moves, the previous run and AGREE are evidence for the previous head.
- Request scoped merge approval through one keeper blocker. State the exact head, review and CI evidence, dry run and scope. The named owner merges with `gh pr merge <number> --merge --match-head-commit <approved-head>` and verifies the merge commit. Use `--goal G<N>` on a blocker when the release is tracked by a room goal.
- Get the operator's authorization for the tag and publish sequence. On the exact release merge commit verify master CI, package version and that the approved dry-run tree matches the release tree. Use `git diff --quiet <dry-run-head> <merge-commit> --` to check the trees. Resolve a mismatch with the keeper before tagging. Check that the tag is unused. The named owner makes the annotated `v<version>` tag at that commit and pushes that tag only. The tag triggers the **Release** workflow.
- Follow the tag run through publication. Confirm the run and tag resolve to the approved merge commit and the release has all five platform archives and `checksums.txt`. Download them into scratch with `gh release download <tag> --dir <scratch>`, verify all five checksums with `shasum -a 256 -c checksums.txt` or `sha256sum -c checksums.txt`, and open the generated notes to check version, release links and upgrade instructions. Stop and report a failure or an uncertain result before attempting another external action. If the tag run fails, leave the tag and any published artifacts in place. Ship the fix in the next patch release under its own approval.

## Verify what users receive

- In a throwaway profile use the actual public installer or the published archive for the host platform. Check the installed version, both command names where supported and the expected setup guidance. Save the paths and output as evidence.
- In another isolated profile install the prior published version. Seed a scratch room and note, run the real `rooms update` path against the public release, and verify the new version and the existing room and note. Check the skill links, migration or backup when relevant. Exercise any additional update route specified by the approval. Keep real config and state outside both profiles.
- Record the publish run, verified hashes, links and observed versions. Report failures before proceeding with the redeploy.

## Deploy the exact commit

- Deploy under the operator's scoped approval and the named build and restart owners. Record the exact authorized commit, current checkout and running daemon, worker roster including existing stopped or held workers, the delivery check and rollback target. Confirm dependencies and any migration acceptance before making changes.
- Claim the stick for shared checkout writes and verify the live guardian. Fetch the approved commit and advance with `git merge --ff-only <approved-sha>`. Check `git rev-parse HEAD` against the approved SHA before installing changed dependencies or building. An unpinned pull can bring in unapproved changes. A SHA mismatch stops the deploy. After the build succeeds, run `tt --version` from the shared checkout and verify the expected version before scheduling the restart. A failed build can leave `tt` unusable for the whole room until you rebuild successfully or restore and rebuild the approved rollback checkout.
- Tell the room when the live build and restart will occur. Release the stick, then schedule one delayed restart in a detached session using the approved service procedure. The restart stops the deploy owner's worker too, so the command must survive that worker's exit. Tell the keeper the actual restart time so the keeper can wake the deploy owner after the agreed interval. Check the new version, a worker carried across the restart and a directed delivery to it. Compare the worker roster at approximately one and five minutes. Follow the approved rollback and repair scope, and report unrelated worker problems to the keeper.
- Report the merge, tag, publication, install/update evidence and deploy results as separate facts. Close a release goal with evidence only when its completion criteria are met.
