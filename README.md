# whatsapp-ru-gateway-bench

Независимый CLI без внешних зависимостей (Node.js 18+) для архитекторов и разработчиков **WhatsApp + LLM ботов в РФ и Казахстане**. Состоит из двух модулей:

1. **`transports` (офлайн-селектор и матрица)** — нейтральное сравнение 5 популярных WhatsApp-транспортов для РФ/СНГ (**Evolution API / Baileys**, **whatsapp-web.js**, **GREEN-API**, **Wazzup24**, **Official Meta WhatsApp Cloud API**) по требованиям к зарубежной карте, риску бана номера, поддержке голосовых `.ogg`, интеграции с amoCRM/Bitrix24/n8n и ежемесячному бюджету.
2. **`probe` (живой бенчмарк LLM-шлюзов)** — параллельный нагрузочный прогон **любого списка OpenAI-совместимых (`/v1/chat/completions`) или Anthropic-совместимых (`/v1/messages`) эндпоинтов** в профиле коротких диалогов мессенджера: измеряет **p50 / p95 TTFT**, скорость генерации (`tok/s`), долю ошибок **HTTP 429 / 5xx**, таймауты и долю валидного структурированного JSON.

---

## Быстрый старт (Node.js 18+, 0 зависимостей)

```bash
git clone https://github.com/kasaraexp/whatsapp-ru-gateway-bench.git
cd whatsapp-ru-gateway-bench

# 1. Сравнить все 5 WhatsApp-транспортов для РФ и Казахстана
node ./bin/cli.mjs transports

# 2. Подобрать транспорт без зарубежной карты и с готовой CRM-интеграцией (amoCRM / Bitrix24)
node ./bin/cli.mjs transports --no-foreign-card --crm --format markdown

# 3. Подобрать self-hosted вариант с минимальным риском бана
node ./bin/cli.mjs transports --self-hosted --min-ban-risk

# 4. Запустить живой бенчмарк своих LLM-шлюзов (скопируйте и заполните examples/gateways.example.json)
cp examples/gateways.example.json gateways.json
node ./bin/cli.mjs probe --config gateways.json --requests 10 --concurrency 3 --format markdown
```

---

## Матрица WhatsApp-транспортов для РФ и Казахстана

| Транспорт | Зарубежная карта | Self-hosted | Риск бана | Голос `.ogg` | CRM / интеграции | Ориентир стоимости (₽) |
|---|:---:|:---:|:---:|:---:|---|---|
| **Evolution API (Baileys)** | Нет | Да | Средний | Да | n8n, Chatwoot, Typebot, Webhook | 0 ₽ (VPS ~600–1 500 ₽/мес) |
| **whatsapp-web.js (WWebJS)** | Нет | Да | Высокий | Да | Custom Node.js, Webhook | 0 ₽ (VPS 2–4 ГБ ~1 000–2 200 ₽/мес) |
| **GREEN-API** | Нет | Нет | Средний | Да | amoCRM, Bitrix24, 1C, n8n, Make | 0 ₽ (Dev) / ~950–1 500 ₽/мес |
| **Wazzup24** | Нет | Нет | Средний* | Да | amoCRM, Bitrix24, PlanFix, RetailCRM | ~3 000–6 000 ₽/мес за канал |
| **Meta WhatsApp Cloud API (WABA)** | Да (или BSP)** | Нет | Низкий | Да | Graph Webhooks, n8n, Make, BSP | 0 ₽ (24ч входящие) + шаблоны ~3–8 ₽ |

_\* У Wazzup24 также доступен канал официального WABA с низким риском бана._  
_\*\* Для разработчиков в Казахстане официальный Meta Cloud API оплачивается картами банков РК напрямую; в РФ обычно используется авторизованный BSP._

---

## Живой прогон LLM-шлюзов (`probe`)

Отредактируйте `examples/gateways.example.json`, указав любые OpenAI- или Anthropic-совместимые эндпоинты и имена переменных окружения с API-ключами (`apiKeyEnv` — ключи не нужно хранить в JSON):

```json
{
  "gateways": [
    {
      "name": "provider-a",
      "protocol": "openai",
      "baseUrl": "https://api.provider-a.example/v1",
      "apiKeyEnv": "PROVIDER_A_KEY",
      "model": "deepseek-chat"
    },
    {
      "name": "provider-b",
      "protocol": "anthropic",
      "baseUrl": "https://api.provider-b.example/v1",
      "apiKeyEnv": "PROVIDER_B_KEY",
      "model": "claude-sonnet-4-5"
    }
  ]
}
```

Запуск пробы с проверкой JSON-ответа бота:

```bash
PROVIDER_A_KEY="sk-..." PROVIDER_B_KEY="sk-..." \
node ./bin/cli.mjs probe --config gateways.json --requests 8 --concurrency 2 --json-check --format markdown --out bench-report.md
```

---

## Полезные нейтральные ресурсы сообщества

- [Рейтинг и телеметрия AI API-шлюзов РФ и РК](https://rullm.org/ranking/)
- [Методика независимого аудита Prompt Caching и стабильности](https://rullm.org/audit/)
- [Интерактивная проверка доступности и задержек шлюзов](https://rullm.org/check/)
- [Гайды по подключению ботов и автоматизации](https://rullm.org/guides/)

---

## English Summary

`whatsapp-ru-gateway-bench` is a zero-dependency Node.js 18+ CLI for Russian and CIS WhatsApp + LLM bot pipelines:
- **`transports`**: Offline comparison and filtering across Evolution API (Baileys), WWebJS, GREEN-API, Wazzup24, and Official Meta WhatsApp Cloud API.
- **`probe`**: Provider-agnostic concurrent benchmark measuring p50/p95 SSE TTFT, throughput (`tok/s`), HTTP 429/5xx error rates, timeouts, and structured JSON output validity across arbitrary OpenAI and Anthropic endpoints.

### Running Tests

```bash
npm test
```

## License

MIT
