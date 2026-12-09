# FORGE Public Release Candidate

This private release candidate is derived from internal FORGE commit `43691b5bcce49e2e87e2b1b13dd335f98f19bfe8`. It is the source set intended for the public `aws-samples/sample-compliance-architecture-advisor` repository after PCSR approval.

## Included scope

- Cognito-only authentication with administrator-created users.
- PACE and ArchitectIQ application code.
- The `sandbox` and `example-own-account` deployment configurations.
- Fictional, opt-in policy fixtures. A default deployment starts empty and does not load sample data.
- MIT-0 license and public contribution material.

## Excluded scope

- LDAP and Active Directory integration, including the vendored `ldap3` and `pyasn1` libraries.
- IAM Identity Center federation.
- Internal source-control configuration, agent instructions, internal runbooks, internal wiki material, internal demonstrations, and internal issue-management scripts.
- `data/` backups, local configuration, build output, dependency directories, deployment artifacts, and internal Git history.
- Design-only interactive prototypes.

## Verification gate

Before publication, scan this exact candidate with GitLab Probe, Holmes for CloudFormation and Python, CDK Nag, npm audit, Opengrep for JavaScript and TypeScript, and the required open-source license review. Attach the resulting evidence, the updated threat model, and this candidate's commit SHA to PCSR `7d5850b8-4f26-4072-aed6-33ccecb01201`.

Do not make this candidate public until the Content Guardian records PCSR resolution.
