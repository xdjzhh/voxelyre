# Database initialization

`init.sql` is independent of the backend source tree. The Docker Compose
PostgreSQL service mounts it into `/docker-entrypoint-initdb.d/` and mounts
`database/ecdict.csv` as `/data/ecdict.csv`.

It creates:

- `dictionary_entry`, populated from `ecdict.csv`;
- `user_storage`, used for MinIO storage metadata;
- the normalized-word index used by the dictionary API.

PostgreSQL runs initialization scripts only when its data volume is created for
the first time. To re-import from a clean development database:

```powershell
docker compose down -v
docker compose up -d --build
```

`down -v` deletes the PostgreSQL and MinIO volumes, so do not use it when data
must be preserved.
