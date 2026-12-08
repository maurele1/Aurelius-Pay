# infrastructure

Environments and deployments as code. Hosting is provisional (DEC-16, 2026-12-08): a major
cloud close to the first market for the pilot, for example AWS Africa (Cape Town, `af-south-1`),
subject to the lawyer's confirmation of data-localisation rules before production.

Rule (ADR-0026): the provider and the region are deployment settings, never written in the
application code. The API, workers and portals only read URLs and secrets from the environment
(`DATABASE_URL`, `API_URL`, `WEBAUTHN_RP_ID`, …), so moving to another region, another provider or a
host in the country does not change the code. Infrastructure-as-code added here must take the
region as a variable.
