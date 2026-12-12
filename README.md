# ops-dashboard

Internal service-status dashboard.

## Local dev

```bash
npm install
npm run mock-api   # terminal 1, serves http://localhost:4000
npm run dev        # terminal 2, serves http://localhost:5173
```

## Docker

```bash
docker build -t ops-dashboard .
docker run -p 5173:5173 ops-dashboard
```

API URL is configured in `.env` (`VITE_API_URL`).
