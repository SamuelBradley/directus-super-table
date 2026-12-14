import type { Field, Filter } from '@directus/types';
import { createDescribeHop } from './describeHop';
import { splitPathSegments } from './resolveRelationalPath';
import { resolveTranslationsCollection } from './resolveTranslationsCollection';

/**
 * Minimal subset of the Directus fields store that this helper depends on.
 * Mirrors the pattern used in `src/utils/displayHeuristics.ts` so consumers
 * can be unit-tested without pulling in the full Pinia store.
 */
interface FieldsStoreLike {
  getField: (collection: string | null, field: string) => Field | null | undefined;
  /** Optional — used to enumerate searchable columns of a translations collection. */
  getFieldsForCollection?: (collection: string) => Field[] | null | undefined;
}

interface RelationsStoreLike {
  getRelationsForField: (
    collection: string,
    field: string
  ) =>
    | Array<{
        collection?: string;
        field?: string;
        related_collection?: string | null;
        meta?: {
          one_collection?: string | null;
          many_collection?: string | null;
          one_field?: string | null;
        } | null;
      }>
    | null
    | undefined;
}

const NON_SEARCHABLE_SPECIALS = new Set([
  'alias',
  'no-data',
  'm2o',
  'o2m',
  'm2m',
  'm2a',
  'files',
  'translations',
]);

const NON_SEARCHABLE_INTERFACES = new Set(['custom-save-as-copy', 'custom_save_as_copy']);

export interface BuildSearchFilterArgs {
  /** The user's raw search input. Empty/whitespace returns null. */
  query: string;
  /** Currently configured (visible) field keys, may include language suffixes (`field:de-DE`) and dot-notation (`translations.name`). */
  visibleFields: string[];
  /** All fields of the collection, used as a fallback search scope when no visible field produces a clause. */
  fieldsInCollection: Field[];
  /** When true, search also scans other searchable collection fields beyond the visible columns. Defaults to true. */
  includeAllCollectionFields?: boolean;
  /** When true, split whitespace-separated search terms so each part can match a different field. Defaults to false. */
  splitSearchTermsAcrossFields?: boolean;
  /** Parent collection name. */
  collection: string;
  fieldsStore: FieldsStoreLike;
  /** Optional — required for top-level translations alias search to work. */
  relationsStore?: RelationsStoreLike;
}

const SEARCHABLE_TEXT_TYPES = ['string', 'text'] as const;
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isValidUUID(value: string): boolean {
  return UUID_REGEX.test(value);
}

function isValidInteger(value: string): boolean {
  return /^\d+$/.test(value);
}

function buildNestedFieldCondition(fieldPath: string, operator: string, value: unknown): Filter {
  const terminalCondition = { [operator]: value };

  return fieldPath
    .split('.')
    .reduceRight<Record<string, unknown>>((acc, part) => ({ [part]: acc }), terminalCondition) as Filter;
}

/**
 * Type of the field a dotted path ends on, walking one relation per segment.
 *
 * Traversal is delegated to `createDescribeHop`, the same schema walker the
 * query and render sides use, because `related_collection` is not always the
 * collection the path descends into: an o2m/m2m relation row lives on the
 * child (`place_name.ghost_community` with `meta.one_field = 'place_names'`),
 * so its `related_collection` points back at the parent. A self-relation
 * (`location.parent.parent.*`) legitimately stays on the same collection.
 * Getting this wrong leaves the type unknown, and an unknown type used to be
 * searched with `_icontains` — which Directus rejects on non-text columns with
 * a 400 that takes down the whole list request.
 */
function getFieldMetadataForPath(
  collection: string,
  fieldPath: string,
  fieldsStore: FieldsStoreLike,
  relationsStore?: RelationsStoreLike
): Field | null {
  if (!relationsStore) return null;

  const describeHop = createDescribeHop(fieldsStore, relationsStore);
  const parts = splitPathSegments(fieldPath);
  let currentCollection: string = collection;

  for (let index = 0; index < parts.length; index++) {
    const part = parts[index]!;
    const field = fieldsStore.getField(currentCollection, part);

    if (!field) return null;
    if (index === parts.length - 1) return field;

    const relatedCollection = describeHop(currentCollection, part).relatedCollection;
    if (!relatedCollection) return null;
    currentCollection = relatedCollection;
  }

  return null;
}

function hasNonSearchableSpecial(field: Field): boolean {
  const special = field.meta?.special;
  return Array.isArray(special) && special.some((value) => NON_SEARCHABLE_SPECIALS.has(value));
}

function isNonSearchableControlField(field: Field): boolean {
  const interfaceName = field.meta?.interface;
  return interfaceName ? NON_SEARCHABLE_INTERFACES.has(interfaceName) : false;
}

function isDirectUserRelationField(
  collection: string,
  fieldKey: string,
  field: Field,
  relationsStore?: RelationsStoreLike
): boolean {
  if (!relationsStore) return false;

  if (field.field === 'user_created' || field.field === 'user_updated') {
    return true;
  }

  const relations = relationsStore.getRelationsForField(collection, fieldKey) ?? [];
  return relations.some((relation) => relation.related_collection === 'directus_users');
}

function isUnhandledTopLevelRelationField(
  collection: string,
  fieldKey: string,
  field: Field,
  relationsStore?: RelationsStoreLike
): boolean {
  if (!relationsStore) return false;
  if (isTranslationsAlias(field)) return false;
  if (isDirectUserRelationField(collection, fieldKey, field, relationsStore)) return false;

  const relations = relationsStore.getRelationsForField(collection, fieldKey) ?? [];
  return relations.length > 0;
}

function buildDirectUserRelationClauses(fieldKey: string, searchValue: string): Filter[] {
  return [
    buildNestedFieldCondition(`${fieldKey}.first_name`, '_icontains', searchValue),
    buildNestedFieldCondition(`${fieldKey}.last_name`, '_icontains', searchValue),
    buildNestedFieldCondition(`${fieldKey}.email`, '_icontains', searchValue),
  ] as Filter[];
}

function tokenizeQuery(query: string): string[] {
  const tokens = query
    .trim()
    .split(/\s+/)
    .map((token) => token.trim())
    .filter(Boolean);

  return [...new Set(tokens)];
}

function buildClausesForSearchValue(args: BuildSearchFilterArgs, searchValue: string): Filter[] {
  const {
    visibleFields,
    fieldsInCollection,
    includeAllCollectionFields = true,
    collection,
    fieldsStore,
    relationsStore,
  } = args;
  const conditions: Filter[] = [];
  const processedFields = new Set<string>();

  const searchIsUUID = isValidUUID(searchValue);
  const searchIsInteger = isValidInteger(searchValue);
  const searchAsInteger = searchIsInteger ? parseInt(searchValue, 10) : null;

  // Visible-field pass
  visibleFields.forEach((fieldKey: string) => {
    // Strip language suffix (e.g. `translations.description:de-DE` → `translations.description`)
    const actualFieldKey = fieldKey.includes(':') ? fieldKey.split(':')[0]! : fieldKey;

    // Avoid duplicate clauses across multi-language configurations
    if (processedFields.has(actualFieldKey)) return;
    processedFields.add(actualFieldKey);

    if (actualFieldKey.includes('.')) {
      const parts = actualFieldKey.split('.');
      const rootField = parts[0]!;
      const nestedField = parts.slice(1).join('.');

      if (rootField === 'translations') {
        // Search across ALL languages so users can find content regardless of the
        // currently displayed language column.
        conditions.push({
          translations: {
            _some: {
              [nestedField]: { _icontains: searchValue },
            },
          },
        });
      } else {
        const nestedFieldMeta = getFieldMetadataForPath(
          collection,
          actualFieldKey,
          fieldsStore,
          relationsStore
        );

        if (nestedFieldMeta?.type === 'uuid' && searchIsUUID) {
          conditions.push(buildNestedFieldCondition(actualFieldKey, '_eq', searchValue));
        } else if (nestedFieldMeta?.type === 'integer' && searchIsInteger) {
          conditions.push(buildNestedFieldCondition(actualFieldKey, '_eq', searchAsInteger));
        } else if (
          // Unresolved types are skipped rather than searched: `_icontains` on
          // a non-text column is rejected with a 400 that fails the entire
          // list request, while skipping only narrows the search.
          nestedFieldMeta &&
          SEARCHABLE_TEXT_TYPES.includes(
            nestedFieldMeta.type as (typeof SEARCHABLE_TEXT_TYPES)[number]
          )
        ) {
          conditions.push(buildNestedFieldCondition(actualFieldKey, '_icontains', searchValue));
        }
      }
      return;
    }

    const field = fieldsStore.getField(collection, actualFieldKey);
    if (!field) return;

    if (isNonSearchableControlField(field)) return;

    // Top-level translations alias — issue #24 Sub-Bug B fix.
    // Detect via `meta.special` so renamed aliases (e.g. `i18n`, `localizations`)
    // work too, not only the literal field name `translations`.
    if (isTranslationsAlias(field) && relationsStore) {
      const translationsClauses = buildTranslationsClauses(
        collection,
        actualFieldKey,
        searchValue,
        fieldsStore,
        relationsStore
      );
      conditions.push(...translationsClauses);
      return;
    }

    if (isDirectUserRelationField(collection, actualFieldKey, field, relationsStore)) {
      conditions.push(...buildDirectUserRelationClauses(actualFieldKey, searchValue));
      return;
    }

    if (isUnhandledTopLevelRelationField(collection, actualFieldKey, field, relationsStore)) {
      return;
    }

    if (hasNonSearchableSpecial(field)) return;

    if (SEARCHABLE_TEXT_TYPES.includes(field.type as (typeof SEARCHABLE_TEXT_TYPES)[number])) {
      conditions.push({ [actualFieldKey]: { _icontains: searchValue } });
    } else if (field.type === 'uuid' && searchIsUUID) {
      conditions.push({ [actualFieldKey]: { _eq: searchValue } });
    } else if (field.type === 'integer' && searchIsInteger) {
      conditions.push({ [actualFieldKey]: { _eq: searchAsInteger } });
    }
    // UUID/integer fields with mismatched input formats are skipped because
    // they only support _eq comparisons in Directus, not _icontains.
  });

  // Cumulative hidden-field pass — also covers columns the user has not added
  // to the layout. Fields already handled in the visible pass are skipped via
  // `processedFields`, so we never emit duplicate clauses.
  if (!includeAllCollectionFields) {
    return conditions;
  }

  fieldsInCollection.forEach((field: Field) => {
    if (processedFields.has(field.field)) return;
    if (field.meta?.hidden === true) return;
    if (isNonSearchableControlField(field)) return;

    if (isDirectUserRelationField(collection, field.field, field, relationsStore)) {
      // Hidden-field search is intentionally broad for scalar text columns, but
      // relation roots should not be added implicitly: they either need explicit
      // nested clauses (visible user fields) or should be skipped.
      processedFields.add(field.field);
      return;
    }

    if (isUnhandledTopLevelRelationField(collection, field.field, field, relationsStore)) {
      processedFields.add(field.field);
      return;
    }

    if (hasNonSearchableSpecial(field)) return;

    if (SEARCHABLE_TEXT_TYPES.includes(field.type as (typeof SEARCHABLE_TEXT_TYPES)[number])) {
      conditions.push({ [field.field]: { _icontains: searchValue } });
      processedFields.add(field.field);
    } else if (field.type === 'uuid' && searchIsUUID) {
      conditions.push({ [field.field]: { _eq: searchValue } });
      processedFields.add(field.field);
    } else if (field.type === 'integer' && searchIsInteger) {
      conditions.push({ [field.field]: { _eq: searchAsInteger } });
      processedFields.add(field.field);
    }
  });

  return conditions;
}

/**
 * Build a Directus filter for the user's search input.
 *
 * Replaces Directus' native `?search=` parameter with an explicit `_or` filter
 * because the native parameter cannot reach across translations and other
 * relational targets that this layout commonly exposes.
 *
 * Behavior overview:
 *
 *   1. Visible-field pass (per layout configuration)
 *      - `translations.<sub>`  → `{ translations: { _some: { <sub>: { _icontains } } } }`
 *      - other dot-notation    → `{ <fieldKey>: { _icontains } }`
 *      - top-level translations alias (issue #24 Sub-Bug B fix):
 *          One outer-_or clause per searchable column:
 *          `{ <aliasField>: { _some: { <col1>: { _icontains } } } }`,
 *          `{ <aliasField>: { _some: { <col2>: { _icontains } } } }`, …
 *          (We deliberately do NOT wrap them in a single `_some._or` because
 *          Directus' query parser does not evaluate `_or` inside `_some`
 *          correctly — it returns all rows.)
 *          Detected via `field.meta.special.includes('translations')`, so it
 *          works for any alias name (e.g. `translations`, `i18n`, `localizations`).
 *      - direct string/text    → `{ <fieldKey>: { _icontains } }`
 *      - direct uuid + valid UUID input → `{ <fieldKey>: { _eq } }`
 *      - direct integer + numeric input → `{ <fieldKey>: { _eq } }`
 *
 *   2. Hidden-field pass — cumulative (issue #24 Sub-Bug A fix)
 *      Runs ALWAYS in addition to the visible pass, not only when the visible
 *      pass yielded nothing. Fields already covered by the visible pass are
 *      skipped via `processedFields` so duplicates do not occur. This makes
 *      the layout's search match the broad coverage of Directus' native
 *      `?search=` parameter, which scans all string/text columns regardless
 *      of which are visible in the layout.
 *      - All string/text fields with `meta.hidden !== true`
 *      - UUID fields when input is a valid UUID
 *      - Integer fields when input is numeric
 *
 * When `splitSearchTermsAcrossFields` is enabled, a multi-word search becomes
 * `{ _and: [{ _or: ...token1... }, { _or: ...token2... }] }` so different
 * fields can satisfy different parts of the query.
 *
 * @returns a filter `{ _or: [...] }`, `{ _and: [...] }`, or `null` if no clauses were produced
 */
export function buildSearchFilter(args: BuildSearchFilterArgs): Filter | null {
  const { query, splitSearchTermsAcrossFields = false } = args;

  if (!query || query.trim() === '') return null;

  const searchValues = splitSearchTermsAcrossFields ? tokenizeQuery(query) : [query.trim()];
  if (searchValues.length === 0) return null;

  const tokenGroups = searchValues
    .map((token) => buildClausesForSearchValue(args, token))
    .filter((conditions) => conditions.length > 0);

  if (tokenGroups.length === 0) return null;
  if (tokenGroups.length === 1) {
    return { _or: tokenGroups[0] } as Filter;
  }

  return {
    _and: tokenGroups.map((conditions) => ({ _or: conditions })),
  } as Filter;
}

function isTranslationsAlias(field: Field): boolean {
  const special = field.meta?.special;
  return Array.isArray(special) && special.includes('translations');
}

/**
 * A field of the translations collection is searchable when it carries text
 * content the user actually authors. We exclude:
 *   - non-text types (integer/uuid PKs, dates, booleans, etc.)
 *   - hidden fields (per `meta.hidden`)
 *   - M2O relation fields (e.g. `<parent>_id`, `languages_code`)
 *   - schema-level foreign keys, in case `meta.special` is missing
 */
function isSearchableTranslationField(field: Field): boolean {
  if (!SEARCHABLE_TEXT_TYPES.includes(field.type as (typeof SEARCHABLE_TEXT_TYPES)[number])) {
    return false;
  }
  if (field.meta?.hidden === true) return false;

  const special = field.meta?.special;
  if (Array.isArray(special) && special.includes('m2o')) return false;

  // Defensive: even when `special` is missing, the schema can tell us a column is a FK.
  if (field.schema && (field.schema as { foreign_key_table?: string | null }).foreign_key_table) {
    return false;
  }

  return true;
}

/**
 * Build one outer-`_or` clause per searchable text field of the translations
 * collection — each clause is a self-contained `{ <alias>: { _some: { <col>: ... } } }`.
 *
 * IMPORTANT: We deliberately do NOT consolidate into a single
 * `{ <alias>: { _some: { _or: [...] } } }` because Directus' query parser
 * does not evaluate `_or` correctly inside `_some` — it ends up matching
 * every row. The top-level-OR construction is verified to work both
 * for "find any" semantics and as a SQL EXISTS join.
 *
 * Returns an empty array when:
 *   - getFieldsForCollection is not available (incomplete store mock)
 *   - the translations collection cannot be resolved (schema not loaded)
 *   - the translations collection has no searchable text columns
 */
function buildTranslationsClauses(
  parentCollection: string,
  aliasFieldKey: string,
  searchValue: string,
  fieldsStore: FieldsStoreLike,
  relationsStore: RelationsStoreLike
): Filter[] {
  if (!fieldsStore.getFieldsForCollection) return [];

  const translationsCollection = resolveTranslationsCollection(
    parentCollection,
    aliasFieldKey,
    relationsStore
  );
  if (!translationsCollection) return [];

  const translationFields = fieldsStore.getFieldsForCollection(translationsCollection) ?? [];
  const clauses: Filter[] = [];
  for (const field of translationFields) {
    if (!isSearchableTranslationField(field)) continue;
    clauses.push({
      [aliasFieldKey]: { _some: { [field.field]: { _icontains: searchValue } } },
    } as Filter);
  }
  return clauses;
}
