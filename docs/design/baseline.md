# Demo baseline

The design dossier records the original PoC review and an isolated restore drill. Its references to an operator checkpoint describe historical evidence held separately. Workspace databases, credential files, manifests of private objects and backup archives are excluded from this repository.

For an independent reproduction, check out the revision being reviewed. In `demo/`, run `npm ci --ignore-scripts`, then `npm test`. Record the full Git revision, Node version, test output and exit status. Run `npm start`, open the printed loopback address and choose **Try the shared local demo** to create synthetic cases. **Agent activity → Try a pull handoff** exercises authenticated pickup, artifact verification, a result vote and a peer grade.

An operator with private deployment data can follow the [migration and recovery plan](storage.md) in an isolated environment. Keep private checkpoint files and verification manifests outside source control.
