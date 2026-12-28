---
id: "change-000012/spec"
status: approved
created: "2026-11-24"
updated: "2026-12-28"
srs:
  - srs-000002
  - srs-000003
scope:
  - "docs/quickstart.md"
  - "instructions/implementation.md"
  - "instructions/workflow.md"
  - "src/cli/arguments.*"
  - "src/cli/cli.test.ts"
  - "src/cli/main.*"
  - "src/cli/output.ts"
  - "src/commands/complete.*"
  - "src/commands/scope.ts"
  - "src/commands/summary.*"
  - "src/commands/validate.ts"
  - "src/documents/*"
  - "src/rules/*"
  - "src/tests/documentation.test.ts"
  - "src/tests/package.integration.ts"
  - "src/tests/validation.test.ts"
  - "src/diagnostics.ts"
  - "src/rules.ts"
  - "templates/plan.md"
  - "templates/README.md"
  - "templates/spec.md"
  - "viaferrata/ideas/document-checks.md"
  - "viaferrata/specs/document-validation.md"
  - "README.md"
  - "viaferrata.toml"
---

# Допуск deep-задачи к completed

## Change Boundaries

Изменение охватывает CLI, формы документов, инструкции и действующие требования к проверке рабочего change. Исполнение проектных проверок остаётся у агента или CI. Режим vibe сохраняет работу без комплекта. Команда не запускает архивирование, коммит или публикацию.

## Requirements

### R-1: Безопасный переход

Переводить рабочий Plan из `in_progress` в `completed` с кодом 0 после проверки статуса `approved` у всех трёх документов, основания согласования, итога, закрытых шагов и границ. Сохранять сторонние правки. При отказе, включая конкурентную правку, сохранить Plan, назвать причину и вернуть ненулевой код. Повтор не меняет файлы.

- Changes:
  - add [srs-000002/R-6]

### R-2: Обязательные проверки

В Definition of Done перечислить обязательные `completion_checks`. Для каждого точного `subject` требовать один применимый `passed` с источником и известной редакцией. Отсутствие, конфликт записей, неизвестный исход, `failed` и `blocked` препятствуют завершению. Применимость обосновывает агент, CLI читает отчёт агента или CI.

- Changes:
  - add [srs-000002/R-7]

### R-3: Проверка каждого AC

При `verification-coverage` для каждого AC требовать ссылку из успешной проверки этой задачи с известной редакцией. Одна проверка может подтвердить несколько AC. В обычном `lite` отсутствие ссылки допуска не блокирует. Агент проверяет все AC. Сохранить чтение прежних отчётов в `vf summary`.

- Changes:
  - add [srs-000002/R-8]

### R-4: Сохранение согласованной политики

Зафиксировать подключение и настройки в Git до первой задачи. Проверять основание решения, сумму принятых `completion_checks` и политику базы `scope` с обязательным `viaferrata.toml`. Не ослаблять профиль для завершения. Принятые поправки отразить в той же Spec без повторного согласования их следствий.

- Changes:
  - add [srs-000002/R-9]

### R-5: Действие правил во времени

Применять новые условия к завершаемому комплекту и ошибкам его зависимостей. Учитывать архивные ID без проверки полноты прежней формы. Показывать предупреждения о расхождениях рабочих документов. Проектный `validate` обязателен при включении в `completion_checks`. Синхронизация SRS и архивирование следуют за переходом.

- Changes:
  - add [srs-000002/R-10]

## Definition of Done

Выполнить проверки по `AGENTS.md`. Для этого change применим следующий перечень.

```yaml
completion_checks:
  - npm run lint
  - npm run format:check
  - npm run typecheck
  - npm test
  - npm run build
  - npm run test:package
  - node bin/vf.ts validate
```
