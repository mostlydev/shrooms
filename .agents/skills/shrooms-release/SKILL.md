---
name: shrooms-release
description: Publish and deploy Shrooms.
---

- Test the merged release commit once. Tag it `v<version>` and push the tag. GitHub builds, smoke-tests, and publishes the archives.
- Check the published assets and checksums. Verify installation and upgrade in scratch.
- For local deployment, fast-forward to the release commit, build, restart once, and confirm the portal and worker sessions recover. Keep stopped workers stopped.
