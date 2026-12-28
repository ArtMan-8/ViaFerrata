---
id: "change-000024/spec"
status: approved
created: "2026-12-15"
updated: "2026-12-28"
srs:
  - srs-000002
  - srs-000003
scope:
  - docs/quickstart.md
  - instructions/workflow.md
  - src/cli/arguments.test.ts
  - src/cli/arguments.ts
  - src/cli/cli.test.ts
  - src/cli/main.ts
  - src/cli/output.ts
  - src/commands/change-input.ts
  - src/commands/scope-approval.ts
  - src/commands/scope.git.ts
  - src/commands/scope.test.ts
  - src/commands/scope.ts
  - templates/README.md
  - viaferrata/archive/changes/change-000024/intent.md
  - viaferrata/archive/changes/change-000024/plan.md
  - viaferrata/archive/changes/change-000024/spec.md
  - viaferrata/specs/srs-000002-document-validation.md
  - viaferrata/specs/srs-000003-cli-tools.md
---

# Восстановление утраченной записи согласования

## Change Boundaries

По решению владельца заменить пример ручного вычисления сумм режимом `vf scope change-NNNNNN --recover <commit>`. Расширить границы до реализации режима, его подсказок, тестов и переноса трёх дельт. Сохранить формат записей, поведение прежних режимов и условия завершения. Не определять согласование по истории Git, статусам или совпадению сумм.

## Requirements

### R-1: Выбор действия

При возобновлении начать с `--check`. Убедиться, что отсутствует именно запись начатой задачи. Сверить принадлежность задачи, исходную базу и оба списка с последним принятым решением. При достаточных основаниях вызвать `--recover`. При отказе по путям сохранить копию, включая индекс и восстановленный файл, до успешного `--check`. При успехе продолжить только порученную работу.

Согласовать справку, диагностику отсутствующего файла, workflow и quickstart. Убрать из руководства шаблонов отдельный раздел с ручной сборкой YAML, оставить назначение записи и ссылку на workflow. Сохранить различия между первым согласованием, восстановлением и повторной записью после принятой дельты. Не перезаписывать чужие или повреждённые файлы.

### R-2: Исходная база и принятые условия

При утрате записи начатой задачи установить исходный коммит и сверить маски и проверки с последним решением. При нехватке сведений запросить недостающее и отложить восстановление. После подтверждения `--recover` записывает полный SHA указанного коммита и обе суммы из Spec. CLI не определяет согласие владельца.

- Changes:
  - modify [srs-000002/R-1]

### R-3: Единый расчёт суммы проверок

Применять к `--recover` тот же расчёт суммы обязательных проверок, что к `--record` и `vf complete`.

- Changes:
  - modify [srs-000002/R-9]

### R-4: Публичный режим восстановления

Включить `--recover <commit>` в число взаимоисключающих обязательных режимов `scope`. Восстанавливать только отсутствующий `approval.yaml`. После сверки условий принимать полный SHA или однозначное шестнадцатеричное сокращение, исключить ветки, `HEAD` и выражения Git. Проверить доступность и принадлежность коммита истории `HEAD`, базовую конфигурацию и входы Spec как при `--record`. Не писать при занятом пути, симлинке, конкуренции или ошибке. После записи показать SHA и проверить пути в том же вызове. Успех даёт 0. При отказе вернуть 2 с причиной, для пути назвать слой Git и путь. Отличать отказ после записи и сохранять восстановленный файл.

- Changes:
  - modify [srs-000003/R-7]

## Definition of Done

```yaml
completion_checks:
  - npm run format:check
  - npm run lint
  - npm run typecheck
  - npm test
  - node --test src/tests/documentation.test.ts
  - node bin/vf.ts validate
  - recovery-cli
  - recovery-decisions
  - srs-delta-review
  - artifact-review
  - git diff --check
  - git diff --cached --check
  - node bin/vf.ts scope change-000024 --check
```

Выполнить проверки по AGENTS.md. Для `recovery-cli` проверить полный цикл восстановления и оба вида отказа. Для `recovery-decisions` сверить правила на проблемном и соседних случаях по Plan. Для `srs-delta-review` сверить три дельты с решением и действующими требованиями. Для `artifact-review` провести независимое ревью и вычитку перед завершением.
