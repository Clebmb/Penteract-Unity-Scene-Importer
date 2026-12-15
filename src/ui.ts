/**
 * Penteract Unity Scene Importer — a Unity canvas laid out the way Unity lays it out.
 *
 * Penteract has no canvas and no UI renderer, so a screen is imported as what it is honest to keep: one flat panel per
 * element, at its own size and where Unity's own rules put it. A RectTransform is solved against its parent's rect,
 * with anchor min/max, pivot, offset min/max, sizeDelta, local scale and local rotation. A HorizontalLayoutGroup,
 * VerticalLayoutGroup or GridLayoutGroup places its children in hierarchy order with Unity's spacing, padding and
 * alignment, and a group nested inside another is placed by the outer group before it places its own children.
 *
 * 1 Unity unit is 1 Penteract unit here too: a canvas value is kept as the number Unity stored, never rescaled. What
 * cannot be solved honestly (a preferred size from a font, a scaler or a layout component this build does not read, a
 * parent rect with no numbers) is named in the note and passed to `onIssue`, so the report lists it instead of
 * dropping it or pretending the panel landed exactly.
 */
import type { SceneUiElement, SceneUiLayoutGroup, SceneUiRect } from "./scene";

export interface UiDetail {
  /** `text`, `image` or `button`, when a script on the object said which it is. */
  readonly kind?: SceneUiElement["kind"];
  readonly text?: string;
  /** The texture key a picture resolved to, or empty. */
  readonly texture?: string;
}

/** One thing the UI solver could not place by Unity's rule, named by object path with one sentence. */
export interface UiIssue {
  readonly path: string;
  readonly reason: string;
}

export interface UiLayoutOptions {
  /** Direct children in Unity's hierarchy order. Default: the elements whose parent is this object, in list order. */
  readonly childrenOf?: (object: number) => readonly number[] | null | undefined;
  /** Called once for each element the solver cannot place honestly, so the report lists it by name. */
  readonly onIssue?: (issue: UiIssue) => void;
}

type Vec2 = readonly [number, number];

const round = (value: number): number => Math.round(value * 100) / 100;
const round4 = (value: number): number => Math.round(value * 10000) / 10000;
const DEG = 180 / Math.PI;

/** Unity's local rotation around Z, in degrees, from a quaternion. */
export function zRotationFromQuaternion(x: number, y: number, z: number, w: number): number {
  const angle = Math.atan2(2 * (w * z + x * y), 1 - 2 * (y * y + z * z));
  return Number.isFinite(angle) ? angle * DEG : 0;
}

/** The layout group class a script name names, or null when it is not one of the three kinds this build solves. */
export function layoutGroupKind(className: string): "horizontal" | "vertical" | "grid" | null {
  const name = cleanClassName(className);
  if (name === "HorizontalLayoutGroup") return "horizontal";
  if (name === "VerticalLayoutGroup") return "vertical";
  if (name === "GridLayoutGroup") return "grid";
  return null;
}

/**
 * A UI component that changes layout but is not one of the three groups: a scaler, a fitter, a LayoutElement or a
 * custom layout group. Each is listed by name, never silently skipped.
 */
export function isUiLayoutAuxiliary(className: string): boolean {
  const name = cleanClassName(className);
  return (
    name === "CanvasScaler" ||
    name === "ContentSizeFitter" ||
    name === "AspectRatioFitter" ||
    name === "LayoutElement" ||
    /LayoutGroup$/.test(name)
  );
}

function cleanClassName(className: string): string {
  const afterNamespace = className.includes("::") ? className.slice(className.lastIndexOf("::") + 2) : className;
  return afterNamespace.replace(/^.*[/.]/, "");
}

export function layoutGroupName(layout: SceneUiLayoutGroup): string {
  return layout.kind === "horizontal"
    ? "HorizontalLayoutGroup"
    : layout.kind === "vertical"
      ? "VerticalLayoutGroup"
      : "GridLayoutGroup";
}

/**
 * Build a complete `SceneUiRect`, deriving offset min/max from anchored position and sizeDelta (Unity's stored
 * fields), or deriving those two from offset min/max when a source carries only the offsets.
 */
export function uiRect(values: {
  readonly anchorMin?: Vec2;
  readonly anchorMax?: Vec2;
  readonly pivot?: Vec2;
  readonly anchoredPosition?: Vec2;
  readonly sizeDelta?: Vec2;
  readonly offsetMin?: Vec2;
  readonly offsetMax?: Vec2;
  readonly rotation?: number;
  readonly scale?: Vec2;
}): SceneUiRect {
  const anchorMin = values.anchorMin ?? ([0, 0] as const);
  const anchorMax = values.anchorMax ?? ([0, 0] as const);
  const pivot = values.pivot ?? ([0.5, 0.5] as const);
  const rotation = values.rotation ?? 0;
  const scale = values.scale ?? ([1, 1] as const);
  let anchoredPosition = values.anchoredPosition;
  let sizeDelta = values.sizeDelta;
  let offsetMin = values.offsetMin;
  let offsetMax = values.offsetMax;
  if ((anchoredPosition === undefined || sizeDelta === undefined) && offsetMin && offsetMax) {
    sizeDelta = [offsetMax[0] - offsetMin[0], offsetMax[1] - offsetMin[1]];
    anchoredPosition = [offsetMin[0] + pivot[0] * sizeDelta[0], offsetMin[1] + pivot[1] * sizeDelta[1]];
  }
  anchoredPosition = anchoredPosition ?? ([0, 0] as const);
  sizeDelta = sizeDelta ?? ([0, 0] as const);
  if (!offsetMin || !offsetMax) {
    offsetMin = [anchoredPosition[0] - pivot[0] * sizeDelta[0], anchoredPosition[1] - pivot[1] * sizeDelta[1]];
    offsetMax = [anchoredPosition[0] + (1 - pivot[0]) * sizeDelta[0], anchoredPosition[1] + (1 - pivot[1]) * sizeDelta[1]];
  }
  return {
    anchorMin,
    anchorMax,
    pivot,
    anchoredPosition,
    sizeDelta,
    offsetMin,
    offsetMax,
    rotation,
    scale,
  };
}

interface RectNumbers {
  readonly anchorMin: Vec2;
  readonly anchorMax: Vec2;
  readonly pivot: Vec2;
  readonly anchoredPosition: Vec2;
  readonly sizeDelta: Vec2;
  readonly offsetMin: Vec2;
  readonly offsetMax: Vec2;
  readonly rotation: number;
  readonly scale: Vec2;
}

function rectNumbers(rect: SceneUiRect): RectNumbers {
  const anchorMin = rect.anchorMin;
  const anchorMax = rect.anchorMax;
  const pivot = rect.pivot;
  let anchoredPosition = rect.anchoredPosition;
  let sizeDelta = rect.sizeDelta;
  let offsetMin = rect.offsetMin;
  let offsetMax = rect.offsetMax;
  if (anchoredPosition !== undefined && sizeDelta !== undefined) {
    offsetMin = [anchoredPosition[0] - pivot[0] * sizeDelta[0], anchoredPosition[1] - pivot[1] * sizeDelta[1]];
    offsetMax = [anchoredPosition[0] + (1 - pivot[0]) * sizeDelta[0], anchoredPosition[1] + (1 - pivot[1]) * sizeDelta[1]];
  } else if (offsetMin !== undefined && offsetMax !== undefined) {
    sizeDelta = [offsetMax[0] - offsetMin[0], offsetMax[1] - offsetMin[1]];
    anchoredPosition = [offsetMin[0] + pivot[0] * sizeDelta[0], offsetMin[1] + pivot[1] * sizeDelta[1]];
  } else {
    anchoredPosition = anchoredPosition ?? ([0, 0] as const);
    sizeDelta = sizeDelta ?? ([0, 0] as const);
    offsetMin = offsetMin ?? [anchoredPosition[0] - pivot[0] * sizeDelta[0], anchoredPosition[1] - pivot[1] * sizeDelta[1]];
    offsetMax = offsetMax ?? [anchoredPosition[0] + (1 - pivot[0]) * sizeDelta[0], anchoredPosition[1] + (1 - pivot[1]) * sizeDelta[1]];
  }
  return {
    anchorMin,
    anchorMax,
    pivot,
    anchoredPosition,
    sizeDelta,
    offsetMin,
    offsetMax,
    rotation: rect.rotation ?? 0,
    scale: rect.scale ?? ([1, 1] as const),
  };
}

/** One element as the solver placed it: its own local rect, its canvas transform and the scale it inherits. */
interface Placed {
  readonly width: number;
  readonly height: number;
  readonly pivot: Vec2;
  readonly matrix: Affine;
  readonly position: Vec2;
  readonly rotation: number;
  readonly scale: Vec2;
  readonly note: string;
}

/** A 2D affine matrix `[a, b, c, d, e, f]`: `x' = a·x + c·y + e`, `y' = b·x + d·y + f`. */
type Affine = readonly [number, number, number, number, number, number];

const IDENTITY_AFFINE: Affine = [1, 0, 0, 1, 0, 0];

function localAffine(pivotPosition: Vec2, rotationDegrees: number, scale: Vec2): Affine {
  const radians = rotationDegrees / DEG;
  const cos = Math.cos(radians);
  const sin = Math.sin(radians);
  return [cos * scale[0], sin * scale[0], -sin * scale[1], cos * scale[1], pivotPosition[0], pivotPosition[1]];
}

function compose(parent: Affine, local: Affine): Affine {
  return [
    parent[0] * local[0] + parent[2] * local[1],
    parent[1] * local[0] + parent[3] * local[1],
    parent[0] * local[2] + parent[2] * local[3],
    parent[1] * local[2] + parent[3] * local[3],
    parent[0] * local[4] + parent[2] * local[5] + parent[4],
    parent[1] * local[4] + parent[3] * local[5] + parent[5],
  ];
}

interface ChildGeometry {
  readonly width: number;
  readonly height: number;
  readonly pivot: Vec2;
  readonly pivotPosition: Vec2;
  readonly rotation: number;
  readonly scale: Vec2;
  /** Whether the anchor rectangle stretches on X or Y (anchorMin differs from anchorMax). */
  readonly stretch: readonly [boolean, boolean];
}

/**
 * One child's rect against its parent's rect, by Unity's rule:
 * `size = |anchorMax − anchorMin|·parentSize + sizeDelta`, the lower-left corner sits at
 * `parentMin + anchorMin·parentSize + offsetMin`, and the pivot sits at `lowerLeft + pivot·size`.
 */
function anchoredGeometry(element: SceneUiElement, parent: { width: number; height: number; pivot: Vec2 }): ChildGeometry {
  if (!element.rect) {
    return {
      width: element.size[0],
      height: element.size[1],
      pivot: [0, 0],
      pivotPosition: [element.position[0], element.position[1]],
      rotation: 0,
      scale: [1, 1],
      stretch: [false, false],
    };
  }
  const rect = rectNumbers(element.rect);
  const spanX = rect.anchorMax[0] - rect.anchorMin[0];
  const spanY = rect.anchorMax[1] - rect.anchorMin[1];
  const width = spanX * parent.width + rect.sizeDelta[0];
  const height = spanY * parent.height + rect.sizeDelta[1];
  const parentMinX = -parent.pivot[0] * parent.width;
  const parentMinY = -parent.pivot[1] * parent.height;
  const minX = parentMinX + rect.anchorMin[0] * parent.width + rect.offsetMin[0];
  const minY = parentMinY + rect.anchorMin[1] * parent.height + rect.offsetMin[1];
  return {
    width,
    height,
    pivot: rect.pivot,
    pivotPosition: [minX + rect.pivot[0] * width, minY + rect.pivot[1] * height],
    rotation: rect.rotation,
    scale: rect.scale,
    stretch: [spanX !== 0, spanY !== 0],
  };
}

function storedGeometry(element: SceneUiElement): ChildGeometry {
  if (element.rect) {
    const rect = rectNumbers(element.rect);
    return {
      width: rect.sizeDelta[0],
      height: rect.sizeDelta[1],
      pivot: rect.pivot,
      pivotPosition: rect.anchoredPosition,
      rotation: rect.rotation,
      scale: rect.scale,
      stretch: [false, false],
    };
  }
  return {
    width: element.size[0],
    height: element.size[1],
    pivot: [0, 0],
    pivotPosition: [element.position[0], element.position[1]],
    rotation: 0,
    scale: [1, 1],
    stretch: [false, false],
  };
}

function placePadding(layout: SceneUiLayoutGroup): { left: number; right: number; top: number; bottom: number } {
  const padding = layout.padding ?? { left: 0, right: 0, top: 0, bottom: 0 };
  return {
    left: padding.left || 0,
    right: padding.right || 0,
    top: padding.top || 0,
    bottom: padding.bottom || 0,
  };
}

function spacingPair(spacing: number | readonly [number, number] | undefined): Vec2 {
  if (Array.isArray(spacing)) return [Number(spacing[0]) || 0, Number(spacing[1]) || 0] as const;
  const value = Number(spacing) || 0;
  return [value, value];
}

/**
 * Place every element relative to its canvas, and name what it is.
 *
 * A parent is another element's object id. When the source carries RectTransform numbers or a layout group, the
 * anchors, pivot, scale, rotation and layout group are solved by Unity's rules. A source that carries neither keeps
 * the older flat placement: a panel's stored position plus its parent's stored position, with a note saying anchors
 * were not recorded. A cycle in the parent chain stops at the element itself, which is a listed fact rather than a
 * hang.
 */
export function flattenUi(
  elements: readonly SceneUiElement[],
  parentOf: (object: number) => number | null,
  detail: ReadonlyMap<number, UiDetail> = new Map(),
  options: UiLayoutOptions = {},
): SceneUiElement[] {
  const hasLayoutNumbers = elements.some((element) => element.rect !== undefined || element.layout !== undefined);
  if (!hasLayoutNumbers) return flattenStored(elements, parentOf, detail);
  return solveLayout(elements, parentOf, detail, options);
}

/* -------------------------------------------------------------------------------------------------------------- */
/* A source with no RectTransform numbers: keep the stored position and say so                                    */
/* -------------------------------------------------------------------------------------------------------------- */

function flattenStored(
  elements: readonly SceneUiElement[],
  parentOf: (object: number) => number | null,
  detail: ReadonlyMap<number, UiDetail>,
): SceneUiElement[] {
  const byObject = new Map(elements.map((element) => [element.object, element]));
  const offsets = new Map<number, [number, number]>();

  const offsetOf = (object: number, seen: Set<number>): [number, number] => {
    const known = offsets.get(object);
    if (known) return known;
    const element = byObject.get(object);
    if (!element || seen.has(object)) return [0, 0];
    seen.add(object);
    const parent = parentOf(object);
    const parentElement = parent === null ? null : byObject.get(parent);
    const base: [number, number] = parentElement && parent !== null ? offsetOf(parent, seen) : [0, 0];
    const offset: [number, number] = [base[0] + element.position[0], base[1] + element.position[1]];
    offsets.set(object, offset);
    return offset;
  };

  return elements.map((element) => {
    const extra = detail.get(element.object);
    const offset = offsetOf(element.object, new Set());
    const kind: SceneUiElement["kind"] = element.kind === "canvas" ? "canvas" : (extra?.kind ?? element.kind);
    const texture = extra?.texture ?? element.texture;
    const text = extra?.text ?? element.text;
    const parts: string[] = [];
    if (kind === "canvas") parts.push("Canvas: a screen plane, kept as the parent of the panels below it");
    else parts.push("Flat panel at its stored position; this source recorded no RectTransform anchors, so they are not re-solved");
    if (!texture && (kind === "image" || kind === "button"))
      parts.push("no texture could be resolved for this element, so it is drawn as an empty panel");
    if (kind === "text" && !text) parts.push("this text component's string is not in the file's own data");
    return {
      kind,
      object: element.object,
      objectPath: element.objectPath,
      text,
      size: [round(element.size[0]), round(element.size[1])] as const,
      position: [round(offset[0]), round(offset[1])] as const,
      texture,
      note: parts.join("; "),
    };
  });
}

/* -------------------------------------------------------------------------------------------------------------- */
/* The solver: anchors, pivots, scale, rotation, then the three layout groups                                      */
/* -------------------------------------------------------------------------------------------------------------- */

function solveLayout(
  elements: readonly SceneUiElement[],
  parentOf: (object: number) => number | null,
  detail: ReadonlyMap<number, UiDetail>,
  options: UiLayoutOptions,
): SceneUiElement[] {
  const byObject = new Map(elements.map((element) => [element.object, element]));
  const placed = new Map<number, Placed>();
  const visiting = new Set<number>();
  const issuesFor = new Map<number, string[]>();

  const pushIssue = (object: number, path: string, reason: string): void => {
    const list = issuesFor.get(object) ?? [];
    if (!list.includes(reason)) list.push(reason);
    issuesFor.set(object, list);
    options.onIssue?.({ path, reason });
  };

  const childrenOf = (object: number): number[] => {
    const explicit = options.childrenOf?.(object);
    const source = explicit !== undefined && explicit !== null ? explicit : elements.filter((entry) => parentOf(entry.object) === object).map((entry) => entry.object);
    const seen = new Set<number>();
    const out: number[] = [];
    for (const id of source) {
      if (id === object || seen.has(id) || !byObject.has(id)) continue;
      seen.add(id);
      out.push(id);
    }
    return out;
  };

  const commitNode = (child: number, parentNode: Placed, geometry: ChildGeometry, note: string): void => {
    if (placed.has(child)) return;
    const local = localAffine(geometry.pivotPosition, geometry.rotation, geometry.scale);
    const matrix = compose(parentNode.matrix, local);
    const scale: Vec2 = [parentNode.scale[0] * geometry.scale[0], parentNode.scale[1] * geometry.scale[1]];
    const node: Placed = {
      width: geometry.width,
      height: geometry.height,
      pivot: geometry.pivot,
      matrix,
      position: [matrix[4], matrix[5]],
      rotation: parentNode.rotation + geometry.rotation,
      scale,
      note,
    };
    placed.set(child, node);
    placeChildren(child, node);
  };

  const placeStored = (child: number, parentNode: Placed, element: SceneUiElement, note: string): void => {
    commitNode(child, parentNode, storedGeometry(element), note);
  };

  const placeAnchoredChild = (child: number, parentNode: Placed, parentElement: SceneUiElement): void => {
    if (placed.has(child)) return;
    const element = byObject.get(child)!;
    if (!element.rect) {
      pushIssue(child, element.objectPath, "This element has no RectTransform numbers, so its stored position and size are used.");
      placeStored(child, parentNode, element, "No RectTransform anchors were recorded for this element, so its stored position and size are used");
      return;
    }
    if (!parentElement.rect) {
      pushIssue(
        child,
        element.objectPath,
        `Its parent “${parentElement.objectPath}” has no RectTransform numbers, so its anchors cannot be solved against the parent rect; its stored anchored position is used.`,
      );
      placeStored(child, parentNode, element, "Its parent has no RectTransform numbers, so its stored anchored position and size are used");
      return;
    }
    const geometry = anchoredGeometry(element, parentNode);
    const zeroX = geometry.stretch[0] && parentNode.width === 0;
    const zeroY = geometry.stretch[1] && parentNode.height === 0;
    if (zeroX || zeroY) {
      const axes = [zeroX ? "width" : "", zeroY ? "height" : ""].filter(Boolean).join(" and ");
      pushIssue(
        child,
        element.objectPath,
        `Its parent rect “${parentElement.objectPath}” has zero ${axes}, so this element's stretch anchors resolve to its stored anchored position.`,
      );
      commitNode(child, parentNode, geometry, `Parent rect has zero ${axes}; stretch anchors resolve to the stored anchored position`);
      return;
    }
    commitNode(child, parentNode, geometry, `RectTransform solved from its anchors and pivot against “${parentElement.objectPath}”`);
  };

  const layoutChildGeometry = (child: number, parentNode: Placed): { element: SceneUiElement; geometry: ChildGeometry } => {
    const element = byObject.get(child)!;
    if (!element.rect) {
      pushIssue(child, element.objectPath, "This element has no RectTransform numbers, so the layout group uses its stored size.");
    }
    return { element, geometry: anchoredGeometry(element, parentNode) };
  };

  const placeLinearChildren = (
    parentElement: SceneUiElement,
    parentNode: Placed,
    children: readonly number[],
    layout: SceneUiLayoutGroup,
  ): void => {
    const groupName = layoutGroupName(layout);
    const horizontal = layout.kind === "horizontal";
    const padding = placePadding(layout);
    const alignment = Number.isFinite(layout.alignment) ? layout.alignment : 0;
    const horizontalAlignment = ((alignment % 3) + 3) % 3; // 0 left, 1 centre, 2 right
    const verticalAlignment = Math.min(2, Math.max(0, Math.floor(alignment / 3))); // 0 top, 1 middle, 2 bottom
    const spacing = typeof layout.spacing === "number" ? layout.spacing : (spacingPair(layout.spacing)[0] ?? 0);
    const control = layout.childControl ?? ([true, true] as const);
    const ordered = layout.reverseArrangement === true ? [...children].reverse() : children;

    const items = ordered.map((child) => {
      const { element, geometry } = layoutChildGeometry(child, parentNode);
      if (element.rect && (control[0] || control[1])) {
        const axes = [control[0] ? "width" : "", control[1] ? "height" : ""].filter(Boolean).join(" and ");
        pushIssue(
          child,
          element.objectPath,
          `The ${groupName} on “${parentElement.objectPath}” controls this child's ${axes} from a preferred size (from text, an image or a LayoutElement), which this build does not compute; the child keeps its authored rect size ${round(geometry.width)} × ${round(geometry.height)}.`,
        );
      }
      return { child, element, geometry };
    });

    const parentMinX = -parentNode.pivot[0] * parentNode.width;
    const parentMinY = -parentNode.pivot[1] * parentNode.height;
    const contentMinX = parentMinX + padding.left;
    const contentMaxX = parentMinX + parentNode.width - padding.right;
    const contentMinY = parentMinY + padding.bottom;
    const contentMaxY = parentMinY + parentNode.height - padding.top;
    const availableWidth = contentMaxX - contentMinX;
    const availableHeight = contentMaxY - contentMinY;
    const note = `Placed by the ${groupName} on “${parentElement.objectPath}” (order, spacing and alignment solved)`;

    if (horizontal) {
      const total = items.reduce((sum, item) => sum + item.geometry.width, 0) + spacing * Math.max(0, items.length - 1);
      const offset =
        horizontalAlignment === 1 ? (availableWidth - total) / 2 : horizontalAlignment === 2 ? availableWidth - total : 0;
      let cursor = contentMinX + offset;
      for (const item of items) {
        const width = item.geometry.width;
        const height = item.geometry.height;
        const minY =
          verticalAlignment === 0
            ? contentMaxY - height
            : verticalAlignment === 1
              ? contentMinY + availableHeight / 2 - height / 2
              : contentMinY;
        const pivotPosition: Vec2 = [cursor + item.geometry.pivot[0] * width, minY + item.geometry.pivot[1] * height];
        commitNode(item.child, parentNode, { ...item.geometry, width, height, pivotPosition }, note);
        cursor += width + spacing;
      }
    } else {
      const total = items.reduce((sum, item) => sum + item.geometry.height, 0) + spacing * Math.max(0, items.length - 1);
      const offset =
        verticalAlignment === 0 ? 0 : verticalAlignment === 1 ? (availableHeight - total) / 2 : availableHeight - total;
      let cursorTop = contentMaxY - offset;
      for (const item of items) {
        const width = item.geometry.width;
        const height = item.geometry.height;
        const minX =
          horizontalAlignment === 0
            ? contentMinX
            : horizontalAlignment === 1
              ? contentMinX + availableWidth / 2 - width / 2
              : contentMaxX - width;
        const minY = cursorTop - height;
        const pivotPosition: Vec2 = [minX + item.geometry.pivot[0] * width, minY + item.geometry.pivot[1] * height];
        commitNode(item.child, parentNode, { ...item.geometry, width, height, pivotPosition }, note);
        cursorTop -= height + spacing;
      }
    }
  };

  const placeGridChildren = (
    parentElement: SceneUiElement,
    parentNode: Placed,
    children: readonly number[],
    layout: SceneUiLayoutGroup,
  ): void => {
    const padding = placePadding(layout);
    const alignment = Number.isFinite(layout.alignment) ? layout.alignment : 0;
    const horizontalAlignment = ((alignment % 3) + 3) % 3;
    const verticalAlignment = Math.min(2, Math.max(0, Math.floor(alignment / 3)));
    const cellSize = layout.cellSize ?? ([100, 100] as const);
    const cellWidth = cellSize[0] || 0;
    const cellHeight = cellSize[1] || 0;
    const spacing = spacingPair(layout.spacing);
    const spacingX = spacing[0];
    const spacingY = spacing[1];
    const startCorner = Math.min(3, Math.max(0, Math.round(layout.startCorner ?? 0)));
    const startAxis = Math.round(layout.startAxis ?? 0) === 1 ? 1 : 0;
    const constraint = Math.min(2, Math.max(0, Math.round(layout.constraint ?? 0)));
    const constraintCount = Math.max(1, Math.floor(layout.constraintCount ?? 2));
    const count = children.length;

    const parentMinX = -parentNode.pivot[0] * parentNode.width;
    const parentMinY = -parentNode.pivot[1] * parentNode.height;
    const contentMinX = parentMinX + padding.left;
    const contentMaxX = parentMinX + parentNode.width - padding.right;
    const contentMinY = parentMinY + padding.bottom;
    const contentMaxY = parentMinY + parentNode.height - padding.top;
    const availableWidth = contentMaxX - contentMinX;
    const availableHeight = contentMaxY - contentMinY;

    let columns: number;
    let rows: number;
    if (constraint === 1) {
      columns = constraintCount;
      rows = Math.max(1, Math.ceil(count / columns));
    } else if (constraint === 2) {
      rows = constraintCount;
      columns = Math.max(1, Math.ceil(count / rows));
    } else {
      const step = cellWidth + spacingX;
      columns = Math.max(1, step > 0 ? Math.floor((availableWidth + spacingX) / step) : 1);
      rows = Math.max(1, Math.ceil(count / columns));
      if (columns * rows < count) rows = Math.ceil(count / columns);
    }
    const gridWidth = columns * cellWidth + Math.max(0, columns - 1) * spacingX;
    const gridHeight = rows * cellHeight + Math.max(0, rows - 1) * spacingY;
    const gridMinX =
      horizontalAlignment === 0 ? contentMinX : horizontalAlignment === 1 ? contentMinX + availableWidth / 2 - gridWidth / 2 : contentMaxX - gridWidth;
    const gridMinY =
      verticalAlignment === 0 ? contentMaxY - gridHeight : verticalAlignment === 1 ? contentMinY + availableHeight / 2 - gridHeight / 2 : contentMinY;
    const fromRight = startCorner === 1 || startCorner === 3;
    const fromBottom = startCorner === 2 || startCorner === 3;

    children.forEach((child, index) => {
      const { geometry } = layoutChildGeometry(child, parentNode);
      const column = startAxis === 1 ? Math.floor(index / rows) : index % columns;
      const row = startAxis === 1 ? index % rows : Math.floor(index / columns);
      const cellX = fromRight ? gridMinX + gridWidth - cellWidth - column * (cellWidth + spacingX) : gridMinX + column * (cellWidth + spacingX);
      const cellY = fromBottom
        ? gridMinY + row * (cellHeight + spacingY)
        : gridMinY + gridHeight - cellHeight - row * (cellHeight + spacingY);
      const pivot = geometry.pivot;
      const pivotPosition: Vec2 = [cellX + pivot[0] * cellWidth, cellY + pivot[1] * cellHeight];
      commitNode(
        child,
        parentNode,
        { ...geometry, width: cellWidth, height: cellHeight, pivotPosition },
        `Placed in the GridLayoutGroup on “${parentElement.objectPath}” at column ${column}, row ${row}, cell ${round(cellWidth)} × ${round(cellHeight)}`,
      );
    });
  };

  const placeChildren = (object: number, node: Placed): void => {
    visiting.add(object);
    const element = byObject.get(object)!;
    const children = childrenOf(object);
    if (children.length) {
      const layout = element.layout;
      if (layout && (layout.kind === "horizontal" || layout.kind === "vertical" || layout.kind === "grid")) {
        if (node.width <= 0 || node.height <= 0) {
          const groupName = layoutGroupName(layout);
          for (const child of children) {
            if (placed.has(child)) continue;
            if (visiting.has(child)) {
              const repeated = byObject.get(child)!;
              pushIssue(child, repeated.objectPath, "The parent chain has a cycle, so this element is not placed again.");
              continue;
            }
            const childElement = byObject.get(child)!;
            pushIssue(
              child,
              childElement.objectPath,
              `The parent rect “${element.objectPath}” is ${round(node.width)} × ${round(node.height)}, so the ${groupName} on it cannot place this child by Unity's rule; the child keeps its stored anchored position and size.`,
            );
            placeStored(child, node, childElement, "Parent rect is empty, so its stored anchored position and size are used");
          }
        } else if (layout.kind === "grid") {
          placeGridChildren(element, node, children, layout);
        } else {
          placeLinearChildren(element, node, children, layout);
        }
      } else {
        for (const child of children) {
          if (placed.has(child)) continue;
          if (visiting.has(child)) {
            const repeated = byObject.get(child)!;
            pushIssue(child, repeated.objectPath, "The parent chain has a cycle, so this element is not placed again.");
            continue;
          }
          placeAnchoredChild(child, node, element);
        }
      }
    }
    visiting.delete(object);
  };

  const placeRoot = (object: number, forcedByCycle: boolean): void => {
    if (placed.has(object)) return;
    const element = byObject.get(object)!;
    let width: number;
    let height: number;
    let pivot: Vec2 = [0.5, 0.5];
    let rotation = 0;
    let scale: Vec2 = [1, 1];
    if (element.rect) {
      const rect = rectNumbers(element.rect);
      width = element.size[0] !== 0 ? element.size[0] : rect.sizeDelta[0];
      height = element.size[1] !== 0 ? element.size[1] : rect.sizeDelta[1];
      pivot = rect.pivot;
      rotation = rect.rotation;
      scale = rect.scale;
    } else {
      width = element.size[0];
      height = element.size[1];
      if (element.rect === undefined && element.kind === "canvas") {
        // A canvas with no RectTransform numbers is kept at its stored size.
      }
    }
    if (forcedByCycle) {
      pushIssue(object, element.objectPath, "The parent chain has a cycle, so this element is placed against its own rect.");
    }
    const matrix = compose(IDENTITY_AFFINE, localAffine([0, 0], rotation, scale));
    const node: Placed = {
      width,
      height,
      pivot,
      matrix,
      position: [0, 0],
      rotation,
      scale,
      note: element.rect
        ? "RectTransform solved against its own root rect"
        : "No RectTransform anchors were recorded for this element, so its stored position and size are used",
    };
    placed.set(object, node);
    placeChildren(object, node);
  };

  const roots = elements.filter((element) => {
    const parent = parentOf(element.object);
    return parent === null || !byObject.has(parent);
  });
  for (const element of roots) placeRoot(element.object, false);
  // A cycle with no root elsewhere would leave elements unplaced; place each against its own rect and say so.
  for (const element of elements) if (!placed.has(element.object)) placeRoot(element.object, true);

  return elements.map((element) => {
    const extra = detail.get(element.object);
    const node = placed.get(element.object);
    const kind: SceneUiElement["kind"] = element.kind === "canvas" ? "canvas" : (extra?.kind ?? element.kind);
    const texture = extra?.texture ?? element.texture;
    const text = extra?.text ?? element.text;
    const parts: string[] = [];
    if (kind === "canvas") parts.push("Canvas: a screen plane, kept as the parent of the panels below it");
    if (node) parts.push(node.note);
    else parts.push("Not placed by the UI solver; its stored position and size are used");
    for (const issue of issuesFor.get(element.object) ?? []) parts.push(issue);
    if (!texture && (kind === "image" || kind === "button"))
      parts.push("no texture could be resolved for this element, so it is drawn as an empty panel");
    if (kind === "text" && !text) parts.push("this text component's string is not in the file's own data");
    const scale = node?.scale ?? ([1, 1] as const);
    const width = node?.width ?? element.size[0];
    const height = node?.height ?? element.size[1];
    const position = node?.position ?? element.position;
    return {
      kind,
      object: element.object,
      objectPath: element.objectPath,
      text,
      size: [round(width * Math.abs(scale[0])), round(height * Math.abs(scale[1]))] as const,
      position: [round(position[0]), round(position[1])] as const,
      texture,
      note: parts.join("; "),
      ...(element.rect || element.layout
        ? { rotation: round(node?.rotation ?? 0), scale: [round4(scale[0]), round4(scale[1])] as const }
        : {}),
    };
  });
}

/** The `m_Text` string of a text component, when its type tree carries one. */
export function textOf(value: Record<string, unknown>): string {
  for (const key of ["m_Text", "m_text", "m_TextString"]) {
    const text = value[key];
    if (typeof text === "string" && text.trim()) return text.slice(0, 512);
  }
  return "";
}
