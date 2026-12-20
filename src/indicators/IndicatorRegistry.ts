import type { BaseIndicator } from './Indicator';
import { getIndicatorCatalogEntry, INDICATOR_CATALOG, type IndicatorCatalogEntry } from './IndicatorCatalog';

export interface SavedIndicatorState {
    type: string;
    visible: boolean;
    params: Record<string, any>;
}

export class IndicatorRegistry {
    public static serialize(
        indicator: BaseIndicator,
        catalog: readonly IndicatorCatalogEntry[] = INDICATOR_CATALOG
    ): SavedIndicatorState {
        const entry = catalog.find(candidate => candidate.matches(indicator));
        const params: Record<string, any> = {};
        indicator.params.forEach(param => { params[param.id] = param.value; });
        return { type: entry?.type ?? 'UNKNOWN', visible: indicator.visible, params };
    }

    public static deserialize(
        state: SavedIndicatorState,
        catalog: readonly IndicatorCatalogEntry[] = INDICATOR_CATALOG
    ): BaseIndicator | null {
        if (!state || typeof state.type !== 'string') return null;
        const entry = getIndicatorCatalogEntry(state.type, catalog);
        if (!entry) return null;

        const indicator = entry.factory();
        indicator.visible = state.visible ?? true;
        if (state.params && typeof state.params === 'object') {
            indicator.updateParams(state.params);
        }
        return indicator;
    }
}
