---
id: "change-000011/spec"
status: approved
created: "2026-11-23"
updated: "2026-12-28"
srs:
  - srs-000001
  - srs-000002
  - srs-000003
scope:
  - "instructions/workflow.md"
  - "src/cli/output.ts"
  - "src/commands/validate.ts"
  - "src/documents/*"
  - "src/rules/*"
  - "src/tests/fixtures/validation/**"
  - "src/tests/archive.test.ts"
  - "src/tests/documentation.test.ts"
  - "src/tests/validation.test.ts"
  - "src/config.ts"
  - "src/diagnostics.ts"
  - "src/rules.ts"
  - "templates/README.md"
  - "viaferrata/ideas/document-checks.md"
  - "viaferrata/ideas/document-format-evolution.md"
  - "viaferrata/specs/built-in-checks.md"
  - "viaferrata/specs/document-validation.md"
---

# Отношения документов и структурное покрытие

## Change Boundaries

Изменение затрагивает команду `vf validate`, правила отношений в [srs-000002] и правила покрытия в [srs-000001]. Формат сводки `checks`, команды создания документов и автоматизация завершения остаются вне области изменения.

## Requirements

### R-1: Типизированные отношения

В обоих профилях проверять отношения всего индекса, включая входящие из неизменённых файлов. Для `Covers` разрешить AC → R Spec или SRS, S Spec → AC или R, S SRS → R SRS, P → AC, R, S или DOD. `Covers` и `Depends on` брать из списков, `Changes` — из поля `changes` YAML-дельты R Spec к R SRS с исключением будущего `add`. Игнорировать примеры и упоминания. При ошибке типа назвать источник, отношение и цель, вернуть ненулевой код. Полноту формы архива не проверять.

- Changes:
  - add [srs-000002/R-4]

### R-2: Самоссылки и циклы

Запретить самоссылки. Связывать `Depends on` только шаги одного Plan, `supersedes` — целые однотипные Intent, SRS, Research или ADR. Выявлять циклы раздельно, выводить адреса и возвращать ненулевой код. Обратные связи вычислять из прямых.

- Changes:
  - add [srs-000002/R-5]

### R-3: Достижимость требования из шага Plan

Помимо прямого `Covers` и пути через AC засчитывать цепочки P → S → R и P → S → AC → R в том же комплекте.

- Changes:
  - modify [srs-000001/R-2]

### R-4: Явное покрытие AC проверками

В `strict` и при явном включении в `lite` предупреждать для каждого AC рабочего Intent без ссылки из результата проверки этой задачи при `in_progress`. Не менять код выхода и условия завершения. Поле `Revision` относится ко всем целям записи, неизвестная редакция сохраняет связь. Состояние `checks`, `Covers` и `Changes` не доказывают результат или редакцию.

- Changes:
  - add [srs-000001/R-7]

## Definition of Done

Проверить сценарии Intent командой `vf validate` на самостоятельных примерах и на репозитории ViaFerrata. Результаты, проверенную редакцию и ограничения сохранить.
