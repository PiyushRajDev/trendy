# StyleSense

Fashion search and recommendations. A NestJS API keeps the catalogue in Postgres, serves search from Elasticsearch, and turns user behaviour into trending and personal recommendations through Redis Streams. A Next.js app sits on top.

It is a learning project, not a production store. See [known limits](#known-limits).

## How it works

```
POST /events ──> dedup (Redis SET NX) ──> Redis Stream
                                             │ consumer group
                                             ▼
                       trending set · recent views · metric counters
                                             │ every 30s
                                             ▼
                                          Postgres

PUT /products ──> Postgres (version check) ──> event ──> Elasticsearch
GET /search   ──> Elasticsearch
```

Decisions worth knowing about:

- **The stream consumer has its own Redis connection.** `XREADGROUP BLOCK` holds a connection until something arrives. When it shared the cache's client, each cache read took 1,958 ms on an idle local Redis. On a separate connection it takes about 1 ms.
- **Updates and the acknowledgement are one transaction.** If the connection drops part way through, the event is retried without being counted twice.
- **Redis transactions do not roll back.** If a command is rejected, the event goes to `stream:events:dead` for inspection instead of being lost.
- **Product updates use a version number.** A write based on stale data gets a 409 instead of overwriting someone else's change.

## Run it

You need Node 22 and Docker.

```bash
cp .env.example apps/api/.env
docker compose up -d postgres redis elasticsearch

cd apps/api && npm install
npm run start:dev          # http://localhost:3000, creates the tables

# in another terminal, once the API is up
cd apps/api && npm run seed
cd ../web && npm install
npm run dev                # http://localhost:3001
```

`docker compose up --build` runs the whole stack in containers.

## Tests

```bash
cd apps/api
npm test                   # unit tests, no services needed

# empties the Redis database and Postgres schema it is pointed at
TEST_REDIS_URL=redis://localhost:6380/15 \
TEST_DATABASE_URL=postgresql://stylesense:stylesense@localhost:5433/stylesense_test \
npm run test:integration
```

The integration tests need a separate database: `docker compose exec postgres createdb -U stylesense stylesense_test`. CI runs both suites on every pull request.

## API

| Method | Path | |
|---|---|---|
| `GET` | `/search?q=&category=&brand=&minPrice=&maxPrice=&sort=&page=&limit=` | Search |
| `POST` | `/search/reindex` | Rebuild the index from Postgres |
| `GET` `POST` | `/products` | List (cursor pagination), create |
| `GET` `PUT` `DELETE` | `/products/:id` | `PUT` needs the current `version` |
| `POST` | `/events` | Track a view, click, cart add or purchase |
| `GET` | `/recommendations/trending`, `/recommendations/:userId` | Trending, or personal to one user |
| `GET` | `/health/live`, `/health/ready` | `ready` is 503 if a dependency is down |

## Known limits

- **There is no authentication.** Anyone who can reach the API can edit products and reindex. Do not expose it publicly.
- Tables come from TypeORM `synchronize`. A real deployment needs migrations.
- "Personalised" means trending products, with a 20% boost for ones the user viewed recently. There is no model behind it.
- Trending scores expire after 15 quiet minutes, but do not fade while events keep arriving.
- Search is not covered by automated tests, because CI does not run Elasticsearch.
