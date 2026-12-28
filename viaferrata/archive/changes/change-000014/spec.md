---
id: "change-000014/spec"
status: approved
created: "2026-11-26"
updated: "2026-12-28"
srs:
  - srs-000003
scope:
  - "docs/quickstart.md"
  - "instructions/sync-and-archive.md"
  - "instructions/workflow.md"
  - "src/cli/arguments.*"
  - "src/cli/cli.test.ts"
  - "src/cli/init.test.ts"
  - "src/cli/main.ts"
  - "src/cli/output.ts"
  - "src/commands/new.*"
  - "src/commands/write-errors.test.ts"
  - "src/documents/index-project.test.ts"
  - "src/tests/archive.test.ts"
  - "src/tests/documentation.test.ts"
  - "src/tests/package.integration.ts"
  - "src/tests/validation.test.ts"
  - "templates/README.md"
  - "viaferrata/archive/changes/change-000001/*"
  - "viaferrata/archive/changes/change-000007/*"
  - "viaferrata/archive/changes/change-000014/*"
  - "viaferrata/changes/change-000001/*"
  - "viaferrata/changes/change-000007/*"
  - "viaferrata/ideas/cli-skills-agents.md"
  - "viaferrata/ideas/document-format-evolution.md"
  - "viaferrata/specs/built-in-checks.md"
  - "viaferrata/specs/cli-tools.md"
  - "viaferrata/specs/document-validation.md"
  - "viaferrata/specs/srs-000001-built-in-checks.md"
  - "viaferrata/specs/srs-000002-document-validation.md"
  - "viaferrata/specs/srs-000003-cli-tools.md"
  - "README.md"
---

# Создание документов по явному типу

## Change Boundaries

Изменяется публичный контракт `vf new`. Параметры `vf init` и процесс дальнейшего редактирования документов сохраняются. Гарантия полной записи действует в момент публикации черновика командой `vf new`.

## Requirements

### R-1: Создание черновиков по типу

Требовать тип `change`, `srs`, `adr` или `research` и одно непустое однострочное название без префикса `--`. Старый вызов и ошибки аргументов дают `E_USAGE`, новый синтаксис в `stderr` и 2 без записи. Для каждого типа выбирать номер от 000001 после максимального ID в рабочем и архивном индексе. Учитывать YAML независимо от имени файла и непосредственные пути `change`. После 999999 выдавать `E_ID_EXHAUSTED`. Ошибки документов дают 1, незавершённая операция — 2, подсказки прежних черновиков не блокируют создание. Публиковать целиком комплект в `changes` либо один файл в `specs`, `adr` или `research` по форме пакета с ID, датами UTC, экранированным заголовком, статусом `draft` и состоянием `not_started` для Plan. Вывести ID, путь и состав с кодом 0. Заменить подсказки перед вызовом `vf validate`. Сбой записи даёт `E_IO`, конфликт — `E_EXISTS`, код 2 без повторного выбора и перезаписи файлов. Конкурентно созданный пустой каталог может быть заменён, авария может оставить временные данные вне индекса.

- Changes:
  - modify [srs-000003/R-4]

### R-2: Руководства и сценарии создания

Help и quickstart показывают вызовы и расположение результата. Инструкции объясняют выбор типа, заполнение и согласование. Агент по умолчанию добавляет к ID самостоятельного документа краткое смысловое имя перед созданием ссылок, сохраняет ID в YAML и сообщает конечный путь. При занятом имени сохраняет исходный файл и сообщает конфликт. В обеих заметках оставить исходную формулировку, проверенный итог, ссылки и открытые вопросы о skills, поиске задач, агентных интеграциях, версии формата и миграции.

### R-3: Размещение постоянных требований и сохранение истории

Добавить к именам трёх рабочих SRS их ID и дефис, сохранить существующий смысловой суффикс и обновить текущие ссылки. Во введении каталога встроенных правил уточнить, как проверяется идентичность при каждом вызове `vf new`. Обновить обзор команд в CLI-SRS. Сохранить исторические описания и scope. Перенести завершённые комплекты change-000001 и change-000007 в архив после сверки обязательств. Сохранить ID и содержание всех восьми файлов, исправить относительные ссылки, затронутые перемещением.

## Definition of Done

```yaml
completion_checks:
  - npm run lint
  - npm run format:check
  - npm run typecheck
  - npm test
  - node --test src/tests/documentation.test.ts
  - npm run build
  - npm run test:package
  - node bin/vf.ts validate
  - node bin/vf.ts scope change-000014
  - git diff --check
  - git diff --cached --check
```

Проверить установленный архив на отдельном проекте, выполнить сценарии AC, сверить изменённые пути и очистку тестовых данных. Записать исходы и ограничения.
