import { asc, eq } from "drizzle-orm";
import type { DbTransaction } from "../db/index.ts";
import {
  menuItemOptionGroups,
  menuOptionGroups,
  menuOptions,
} from "../db/schema.ts";
import { fromCents, toCents } from "./money.ts";

type DraftOption = {
  id: number;
  name: string;
  priceDelta: string;
  isAvailable: boolean;
  groupId: number;
  groupName: string;
  groupSortOrder: number;
  optionSortOrder: number;
};

type DraftMenuItem = {
  id: number;
  name: string;
  price: string;
  isAvailable: boolean;
  isHidden: boolean;
};

type DraftLine = {
  menuItem: DraftMenuItem;
  quantity: number;
  note: string;
  options: DraftOption[];
};

export type PricedLine = DraftLine & {
  unitPrice: string;
  lineTotal: string;
};

export type OptionGroupForValidation = {
  id: number;
  name: string;
  minSelections: number;
  maxSelections: number;
  options: DraftOption[];
};

type SelectionResult =
  | { ok: true; options: DraftOption[] }
  | {
      ok: false;
      code:
        | "OPTION_INVALID"
        | "OPTION_UNAVAILABLE"
        | "OPTION_SELECTION_INVALID";
      message: string;
      groupId?: number;
      minSelections?: number;
      maxSelections?: number;
      selected?: number;
    };

const selectionMessage = (group: OptionGroupForValidation): string => {
  if (group.minSelections === group.maxSelections && group.minSelections === 1)
    return `Choose exactly one option for ${group.name}.`;
  if (group.minSelections === group.maxSelections)
    return `Choose exactly ${group.minSelections} options for ${group.name}.`;
  return `Choose between ${group.minSelections} and ${group.maxSelections} options for ${group.name}.`;
};

export const validateOptionSelection = (
  groups: OptionGroupForValidation[],
  optionIds: number[],
): SelectionResult => {
  const byId = new Map<number, DraftOption>();
  for (const group of groups)
    for (const option of group.options) byId.set(option.id, option);

  const selected: DraftOption[] = [];
  const seen = new Set<number>();
  for (const optionId of optionIds) {
    if (seen.has(optionId)) continue;
    seen.add(optionId);
    const option = byId.get(optionId);
    if (!option)
      return {
        ok: false,
        code: "OPTION_INVALID",
        message: "An option does not belong to this menu item.",
      };
    if (!option.isAvailable)
      return {
        ok: false,
        code: "OPTION_UNAVAILABLE",
        message: `${option.name} is sold out.`,
      };
    selected.push(option);
  }

  for (const group of groups) {
    const count = selected.filter(
      (option) => option.groupId === group.id,
    ).length;
    if (count < group.minSelections || count > group.maxSelections)
      return {
        ok: false,
        code: "OPTION_SELECTION_INVALID",
        message: selectionMessage(group),
        groupId: group.id,
        minSelections: group.minSelections,
        maxSelections: group.maxSelections,
        selected: count,
      };
  }

  return { ok: true, options: selected };
};

export const summarizeDraft = (
  lines: Pick<DraftLine, "quantity" | "menuItem" | "options">[],
): { itemCount: number; subtotal: string; total: string } => {
  let itemCount = 0;
  let subtotal = 0;
  for (const line of lines) {
    const unit =
      toCents(line.menuItem.price) +
      line.options.reduce((sum, option) => sum + toCents(option.priceDelta), 0);
    itemCount += line.quantity;
    subtotal += unit * line.quantity;
  }
  const total = fromCents(subtotal);
  return { itemCount, subtotal: total, total };
};

export const priceDraftLine = (line: DraftLine): PricedLine => {
  const unit =
    toCents(line.menuItem.price) +
    line.options.reduce((sum, option) => sum + toCents(option.priceDelta), 0);
  return {
    ...line,
    unitPrice: fromCents(unit),
    lineTotal: fromCents(unit * line.quantity),
  };
};

export const loadItemOptionGroups = async (
  tx: DbTransaction,
  menuItemId: number,
): Promise<OptionGroupForValidation[]> => {
  const rows = await tx
    .select({
      groupId: menuOptionGroups.id,
      groupName: menuOptionGroups.name,
      minSelections: menuOptionGroups.minSelections,
      maxSelections: menuOptionGroups.maxSelections,
      groupSortOrder: menuOptionGroups.sortOrder,
      optionId: menuOptions.id,
      optionName: menuOptions.name,
      priceDelta: menuOptions.priceDelta,
      isAvailable: menuOptions.isAvailable,
      optionSortOrder: menuOptions.sortOrder,
    })
    .from(menuItemOptionGroups)
    .innerJoin(
      menuOptionGroups,
      eq(menuItemOptionGroups.optionGroupId, menuOptionGroups.id),
    )
    .innerJoin(menuOptions, eq(menuOptions.groupId, menuOptionGroups.id))
    .where(eq(menuItemOptionGroups.menuItemId, menuItemId))
    .orderBy(
      asc(menuOptionGroups.sortOrder),
      asc(menuOptionGroups.id),
      asc(menuOptions.sortOrder),
      asc(menuOptions.id),
    );

  const groups = new Map<number, OptionGroupForValidation>();
  for (const row of rows) {
    let group = groups.get(row.groupId);
    if (!group) {
      group = {
        id: row.groupId,
        name: row.groupName,
        minSelections: row.minSelections,
        maxSelections: row.maxSelections,
        options: [],
      };
      groups.set(row.groupId, group);
    }
    group.options.push({
      id: row.optionId,
      name: row.optionName,
      priceDelta: row.priceDelta,
      isAvailable: row.isAvailable,
      groupId: row.groupId,
      groupName: row.groupName,
      groupSortOrder: row.groupSortOrder,
      optionSortOrder: row.optionSortOrder,
    });
  }
  return [...groups.values()];
};
