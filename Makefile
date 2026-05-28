

.PHONY: help up infra down restart rebuild destroy logs ps \
	install build dev prod start app \
	migrate migrate-dev \
	clean clean-data clean-all wipe lint test

COMPOSE := docker compose
SLEEP_DB := sleep 3
# Совпадает с `name:` в docker-compose.yml (label образов compose)
COMPOSE_PROJECT_NAME ?= bot-trader
# Должны совпадать с POSTGRES_* в docker-compose / .env (по умолчанию trader)
POSTGRES_USER ?= trader
POSTGRES_DB ?= trader

help:
	@echo "Trader — команды"
	@echo ""
	@echo "  Docker (сервер / прод):"
	@echo "    make up          — весь стек: Postgres + Redis + Nest в контейнере bot-trader (--build)"
	@echo "    make infra       — только Postgres + Redis (локально под npm run start:dev)"
	@echo "    make down        — остановить контейнеры (данные в volume сохраняются)"
	@echo "    make restart     — перезапустить контейнеры"
	@echo "    make rebuild     — down -v → clean → up (образ + пустая БД)"
	@echo "    make destroy     — остановить и УДАЛИТЬ volumes (то же для БД, без пересборки)"
	@echo "    make logs        — логи контейнеров (follow)"
	@echo "    make ps          — статус контейнеров"
	@echo ""
	@echo "  Приложение:"
	@echo "    make install     — npm install"
	@echo "    make dev         — только nest --watch (БД уже доступна по DATABASE_URL)"
	@echo "    make start       — Docker: postgres+redis + миграции + start:dev (нужен docker compose)"
	@echo "    make app         — без Docker: миграции + start:dev (PostgreSQL по DATABASE_URL в .env)"
	@echo "    make prod        — build + start:prod"
	@echo "    make build       — nest build"
	@echo ""
	@echo "  База (Drizzle):"
	@echo "    make migrate           — node dist/src/migrate.js в контейнере (postgres + образ bot-trader)"
	@echo "    make migrate-dev       — drizzle-kit generate (новая миграция, локально)"
	@echo "    make migrate-dev name=xxx — то же с именем"
	@echo ""
	@echo "  Прочее:"
	@echo "    make clean       — dist/, образ сервиса bot-trader проекта, docker image prune, builder prune (кеш сборки)"
	@echo "    make clean-data  — очистить данные: TRUNCATE в Postgres + FLUSHALL в Redis (docker compose: postgres и redis; без npx). При другом POSTGRES_*: make clean-data POSTGRES_USER=u POSTGRES_DB=d"
	@echo "    make clean-all   — clean + node_modules/"
	@echo "    make wipe        — полная очистка: destroy + clean + docker volume prune (всё сбросить под ноль)"
	@echo "    make lint        — eslint"
	@echo "    make test        — jest"

# --- Docker ---

up:
	@$(COMPOSE) up -d --build postgres redis
	@$(SLEEP_DB)
	@$(COMPOSE) run --rm bot-trader node dist/src/migrate.js
	@$(COMPOSE) up -d bot-trader

infra:
	@$(COMPOSE) up -d postgres redis

down:
	@$(COMPOSE) down

restart:
	@$(COMPOSE) restart

# Порядок: стек + volumes → prune Docker → up (иначе миграции падают: таблицы есть, журнал drizzle пуст)
rebuild:
	@$(MAKE) destroy
	@$(MAKE) clean
	@$(MAKE) up

destroy:
	@$(COMPOSE) down -v

logs:
	@$(COMPOSE) logs -f

ps:
	@$(COMPOSE) ps

# --- App ---

install:
	@npm install

build:
	@npm run build

dev:
	@npm run start:dev

prod: build
	@npm run start:prod

start: infra
	@echo "Ожидание Postgres..."
	@$(SLEEP_DB)
	@npm run build
	@npm run migrate
	@npm run start:dev

# Без Docker: PostgreSQL (и при необходимости Redis) вы поднимаете сами; строки в .env
app: build
	@npm run migrate
	@npm run start:dev

migrate:
	@$(COMPOSE) up -d postgres
	@$(SLEEP_DB)
	@$(COMPOSE) run --rm bot-trader node dist/src/migrate.js

migrate-dev:
	@pnpm run generate -- $(if $(name),--name=$(name),)

# --- Clean ---

clean:
	@rm -rf dist
	@rm -rf node_modules
	@docker system prune -af --volumes


clean-data:
	@echo "Очистка PostgreSQL (OrderIntent, AuditLog, TelegramUser, BotState, PairSwitchLog)..."
	@$(COMPOSE) exec -T postgres psql -U $(POSTGRES_USER) -d $(POSTGRES_DB) -v ON_ERROR_STOP=1 -c 'TRUNCATE TABLE "OrderIntent", "AuditLog", "TelegramUser", "BotState", "PairSwitchLog" RESTART IDENTITY CASCADE;'
	@echo "Очистка Redis (docker compose service redis)..."
	@$(COMPOSE) exec -T redis redis-cli FLUSHALL

wipe:
	@$(MAKE) destroy
	@$(MAKE) clean
	@docker volume prune -f


lint:
	@npm run lint

test:
	@npm test
