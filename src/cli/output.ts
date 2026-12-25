import path from "node:path";

import type { InitResult } from "../commands/init.ts";
import type { ValidationResult } from "../commands/validate.ts";
import type { Config } from "../config.ts";
import { exitCode } from "../diagnostics.ts";
import { instructionFiles } from "../resources.ts";
import { coverageRules } from "../rules/coverage.ts";
import { commandHelp } from "./arguments.ts";

export const help = `ViaFerrata — подключение проекта, создание черновиков и структурная проверка документов

vf --help
vf --version
${commandHelp}

new, current, validate, scope и complete ищут ближайший viaferrata.toml вверх от cwd. Ошибка конфигурации останавливает поиск.
current показывает принятые SRS, требования, связанные сценарии и рабочие дельты.
Для scope нужны рабочая Spec и .viaferrata/changes/<change-id>/scope.yaml от корня проекта. Выберите один режим.
--check сверяет маски из scope.yaml с принятыми и проверяет изменённые пути Git.
--digest выводит сумму масок из scope.yaml.
--record после согласования записывает в approval.yaml исходную базу Git и суммы масок из scope.yaml и списка completion_checks из Spec. При принятой дельте сохраняет исходную базу.
--recover <commit> восстанавливает отсутствующий approval.yaml по полному или однозначному сокращённому SHA исходного коммита, scope.yaml и рабочей Spec, затем проверяет пути. При отказе по путям запись сохраняется.
init использует path либо cwd; первое подключение внутри другого проекта запрещено.
Опции --profile и --documents-root допускаются до и после init, значение — через пробел или =; повторы запрещены.
--help и --version используются самостоятельно, без команды и других опций.
init подключает существующий каталог; для новой конфигурации обязателен --profile.
new создаёт комплект change или один документ выбранного типа по форме пакета.
validate проверяет метаданные, ID, обязательные разделы, placeholders и наличие внутренних адресатов без изменения файлов. Для URL в issue проверяется только синтаксис, без обращения к трекеру.
complete без опций проверяет условия завершения deep-задачи и обновляет execution рабочего Plan.
--check-deltas сверяет подтверждения modify и remove для завершённого рабочего комплекта без записи.
Инструкции: ${instructionFiles.workflow}
Руководство форм: ${instructionFiles.templates}
`;
export const limitations =
  "vf validate проверяет структуру документов и связи между ними. Команда не оценивает смысл требований, не подтверждает согласование человеком и не запускает тесты поведения программы. Изменённые пути Git проверяет vf scope change-NNNNNN --check. Для выбранной deep-задачи vf complete change-NNNNNN проверяет условия допуска и при успехе переводит Plan в completed. Одного успеха vf validate для перехода недостаточно.";

export function initReport(result: InitResult): string {
  const { config, files, instructions } = result;
  return [
    `Корень: ${config.root}`,
    `Профиль: ${config.profile}`,
    `Корень документов: ${config.documentsRoot}`,
    ...files.map(({ file, action }) => `${file}: ${action}`),
    `Инструкции: ${instructions.workflow}`,
    `Руководство форм: ${instructions.templates}`,
    "Подключение подготовлено. Откройте проект с агентом и опишите задачу: что хотите изменить и по чему поймёте, что готово.",
    "Правило .gitignore исключает неотслеживаемую .viaferrata/; ранее tracked данные требуют отдельного решения.",
    "Подключение проекта не подтверждает согласование или завершение задачи. Профиль strict включает дополнительные проверки для deep-задач.",
  ].join("\n");
}

export function createdReport(config: Config, id: string, destination: string): string {
  const relative = path.relative(config.root, destination);

  if (!id.startsWith("change-")) {
    return `Создан ${id}: ${path.basename(destination)}. Черновик требует заполнения.\n${relative}\nДо создания файловых ссылок выберите имя файла по разделу «Назначение разделов» руководства форм из vf --help.`;
  }

  return `Создан ${id}: intent.md, spec.md, plan.md. Черновик требует заполнения.
${relative}
Статус: draft. Подготовьте .viaferrata/changes/${id}/scope.yaml со списком масок scope. Учтите пути SRS и архива. Если дополнительных путей нет, укажите scope: []. В Spec укажите completion_checks в разделе Definition of Done.
Покажите владельцу заполненные Intent, Spec и Plan вместе с масками. Только после согласования выполните vf scope ${id} --record и при успехе сразу vf scope ${id} --check.`;
}

export function validationReport(config: Config, result: ValidationResult): string[] {
  const lines: string[] = [];
  const code = exitCode(result.diagnostics);
  const errors = result.diagnostics.filter((d) => d.severity === "error").length;

  lines.push(
    `Корень: ${config.root}\nПрофиль: ${config.profile}\nДокументов: ${result.documents.length}; ошибок: ${errors}; предупреждений: ${result.diagnostics.length - errors}.`,
  );

  lines.push(
    "Охват: YAML/метаданные, ID/размещение, дельты, ссылки, типы отношений и циклы Depends on и supersedes; текущая форма вне архива. Архив индексируется без проверки полноты актуальной формы. Историческая идентичность не доказывает редакцию требования.",
  );

  lines.push(
    code === 2
      ? "Неполный охват: проверка не завершена."
      : code === 1
        ? "Обнаружены ошибки базовой структуры."
        : "Базовая структура проверена.",
  );

  if (!result.documents.length) {
    lines.push("Документов нет; это не подтверждает готовность проекта.");
  }

  if (config.enabledRules.has(coverageRules.planRequirementCoverage.id)) {
    lines.push(
      `Включено правило ${coverageRules.planRequirementCoverage.id}: связи шагов Plan с требованиями рабочих deep-комплектов.`,
    );
  }

  if (config.enabledRules.has(coverageRules.verificationCoverage.id)) {
    lines.push(
      `Включено правило ${coverageRules.verificationCoverage.id}: при завершении проверяются результаты для каждого AC.`,
    );
  }

  lines.push(limitations);
  return lines;
}

export function failedValidationReport(root: string): string {
  return `Корень: ${root}\nПрофиль: не установлен из-за ошибки.\nДокументов: 0; проход не выполнен.\nНеполный охват: проверка не завершена.\n${limitations}`;
}
