

.PHONY: help up infra down restart rebuild destroy reset-db logs ps \
	install build dev prod start app \
	migrate migrate-dev \
	clean clean-data clean-all lint test \
	prepare-live

export COMPOSE_BAKE ?= false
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
	@echo "    make infra       — только Postgres + Redis (локально под npm run dev)"
	@echo "    make down        — остановить контейнеры (данные в volume сохраняются)"
	@echo "    make restart     — перезапустить контейнеры"
	@echo "    make rebuild     — пересобрать образ + миграции + up. ДАННЫЕ БД СОХРАНЯЮТСЯ"
	@echo "    make reset-db    — УДАЛИТЬ данные БД и создать заново (с подтверждением)"
	@echo "    make destroy     — остановить и УДАЛИТЬ volumes (с подтверждением)"
	@echo "    make logs        — логи контейнеров (follow)"
	@echo "    make ps          — статус контейнеров"
	@echo ""
	@echo "  Приложение:"
	@echo "    make install     — npm install"
	@echo "    make dev         — только nest --watch (БД уже доступна по DATABASE_URL)"
	@echo "    make start       — Docker: postgres+redis + миграции + dev (нужен docker compose)"
	@echo "    make app         — без Docker: миграции + dev (PostgreSQL по DATABASE_URL в .env)"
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
	@echo "    make lint        — eslint"
	@echo "    make test        — jest"
	@echo ""
	@echo "  Go-live (переход на реальные ключи MEXC):"
	@echo "    make prepare-live — остановить bot-trader, очистить тестовые данные (в т.ч. банк),"
	@echo "                        применить миграции, пересоздать bot-trader с текущим .env."
	@echo "                        Postgres/Redis и другие контейнеры на VPS не трогает."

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

# Пересборка образа без потери данных: volume pgdata не трогаем, миграции идемпотентны.
rebuild:
	@$(COMPOSE) down
	@$(COMPOSE) build --no-cache bot-trader
	@$(MAKE) up

# Единственный «санкционированный» способ стереть БД.
reset-db:
	@printf 'Удалить ВСЕ данные Postgres (volume pgdata) и создать БД заново? [y/N] ' && read ans && [ "$$ans" = "y" ] || { echo "Отменено."; exit 1; }
	@$(COMPOSE) down -v
	@$(COMPOSE) up -d postgres redis
	@$(SLEEP_DB)
	@$(COMPOSE) run --rm bot-trader node dist/src/migrate.js
	@echo "БД пересоздана."

destroy:
	@printf 'Остановить стек и УДАЛИТЬ volumes (данные Postgres будут потеряны)? [y/N] ' && read ans && [ "$$ans" = "y" ] || { echo "Отменено."; exit 1; }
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
	@npm run dev

prod: build
	@npm run start:prod

start: infra
	@echo "Ожидание Postgres..."
	@$(SLEEP_DB)
	@npm run build
	@npm run migrate
	@npm run dev

# Без Docker: PostgreSQL (и при необходимости Redis) вы поднимаете сами; строки в .env
app: build
	@npm run migrate
	@npm run dev

migrate:
	@$(COMPOSE) up -d postgres
	@$(SLEEP_DB)
	@$(COMPOSE) run --rm bot-trader node dist/src/migrate.js

migrate-dev:
	@pnpm run generate -- $(if $(name),--name=$(name),)

# --- Clean ---

# Никакого `docker system prune --volumes`: он сносит volumes всех проектов, включая pgdata.
clean:
	@rm -rf dist
	@$(COMPOSE) rm -f -s bot-trader 2>/dev/null || true
	@docker image rm -f $(COMPOSE_PROJECT_NAME)-bot-trader 2>/dev/null || true

clean-all: clean
	@rm -rf node_modules


# Список таблиц ЗАХАРДКОЖЕН (HR-2): новая stateful-таблица, не добавленная сюда,
# переживает вайп и оставляет бота с призрачным состоянием.
# SpotPosition обязана быть в списке: позиция живёт в ней, а не в колонках BotState
# (миграция 0009). Без неё вайп оставлял бы бота с нулевым банком и призрачной позицией.
# Momentum (миграция 0010): FuturesPosition — открытые перп-позиции, RebalanceLog —
# история ребалансов, StrategyEquityDaily — кривая эквити, по которой crash-фильтр
# решает «в рынке / в кэше». Последняя особенно критична: непочищенная эквити от
# тестового прогона дала бы фильтру чужую SMA и он ушёл бы в кэш (или наоборот)
# на данных, которых у боевого банка не было.
# SpotPosition/AiDecision уйдут отсюда вместе с удалением спот-кода (Этап 6 миграции).
clean-data:
	@echo "Очистка PostgreSQL (таблицы OrderIntent, CapitalLedger, AuditLog, TelegramUser, BotState, SpotPosition, FuturesPosition, StrategyEquityDaily, RebalanceLog)..."
	@$(COMPOSE) exec -T postgres psql -U $(POSTGRES_USER) -d $(POSTGRES_DB) -v ON_ERROR_STOP=1 -c 'TRUNCATE TABLE "OrderIntent", "CapitalLedger", "AuditLog", "TelegramUser", "BotState", "SpotPosition", "FuturesPosition", "StrategyEquityDaily", "RebalanceLog" RESTART IDENTITY CASCADE;'
	@echo "Очистка Redis (docker compose service redis)..."
	@$(COMPOSE) exec -T redis redis-cli FLUSHALL

# Полная подготовка к боевому запуску: стоп только bot-trader (postgres/redis не трогаем,
# другие проекты/контейнеры на VPS — тем более, docker compose скоуплен на этот стек),
# очистка тестовых данных (включая банк CapitalLedger), миграции схемы, пересоздание
# контейнера — чтобы подхватить новые ключи MEXC_API_KEY/SECRET из .env.
prepare-live:
	@echo "⚠️  НЕОБРАТИМО: удалит историю сделок, банк (CapitalLedger), состояние позиции,"
	@echo "    пользователей Telegram и аудит-лог. Postgres/Redis продолжат работать,"
	@echo "    другие контейнеры на VPS не затрагиваются."
	@echo ""
	@echo "⚠️  ТОЛЬКО ВНЕ РЫНКА. Монеты на MEXC вайп не трогает, но бот забудет о позиции:"
	@echo "    стопы синтетические (живут в процессе), поэтому купленное останется на бирже"
	@echo "    без SL/TP/трейла и не будет продано. Обновить код с сохранением банка и"
	@echo "    открытой позиции — это 'make rebuild' (миграции применятся, данные уцелеют)."
	@printf 'Продолжить? [y/N] ' && read ans && [ "$$ans" = "y" ] || { echo "Отменено."; exit 1; }
	@echo "1/4 Останавливаю bot-trader..."
	@$(COMPOSE) stop bot-trader
	@$(COMPOSE) rm -f bot-trader
	@echo "2/4 Очищаю тестовые данные (Postgres + Redis)..."
	@$(MAKE) clean-data
	@echo "3/4 Применяю миграции схемы..."
	@$(COMPOSE) run --rm bot-trader node dist/src/migrate.js
	@echo "4/4 Пересоздаю bot-trader (подхватит новые ключи из .env)..."
	@$(COMPOSE) up -d --force-recreate bot-trader
	@echo "Готово. В Telegram: /start → «▶️ Включить автоторговлю» → ввести банк заново."


lint:
	@npm run lint

test:
	@npm test
