import type { BaseIndicator } from './Indicator';
import {
    ChronosV52SystemIndicator,
    CVDIndicator,
    DTFXStrictCBCIndicator,
    EMAIndicator,
    EmaSmaCrossIndicator,
    ExhaustionIndicator,
    HTFBiasIndicator,
    HTFBoxIndicator,
    HTFProjectionsIndicator,
    MarketSessionsIndicator,
    PeriodSeparatorIndicator,
    ProtectedHighsLowsIndicator,
    SMAIndicator,
    StrictCBCWaveIndicator,
    StrictCBCZigZagIndicator,
    TemplateTeacherIndicator,
    VolumeCandleSizeIndicator,
    VolumeIndicator,
    VolatilityAdjustedMeanIndicator
} from './plugins';

export interface IndicatorContractProfile {
    readonly name: string;
    readonly params?: Readonly<Record<string, unknown>>;
    readonly htfConfigs?: ReadonlyArray<{
        readonly label: string;
        readonly tfMs: number;
        readonly params: Readonly<Record<string, unknown>>;
    }>;
    readonly barCount?: number;
    readonly expectEvents?: boolean;
    readonly candleProfile?: 'chronos' | 'strength8';
}

export type IndicatorCategory = 'TECHNICAL' | 'USER_TEACHER' | 'VISUAL';
export type IndicatorExportSource = 'ML1_CONFIG_D' | 'CATALOG_TEACHER' | 'NONE';

export interface IndicatorCatalogEntry {
    readonly type: string;
    readonly name: string;
    readonly category: IndicatorCategory;
    readonly exportSource?: IndicatorExportSource;
    readonly showInPicker: boolean;
    readonly isCausalTeacher?: boolean;
    readonly factory: () => BaseIndicator;
    readonly matches: (indicator: BaseIndicator) => boolean;
    readonly legacyAliases?: readonly string[];
    readonly contractProfiles?: readonly IndicatorContractProfile[];
}

export const INDICATOR_CATALOG: readonly IndicatorCatalogEntry[] = Object.freeze([
    {
        type: 'SMA',
        name: 'SMA',
        category: 'TECHNICAL',
        exportSource: 'ML1_CONFIG_D',
        showInPicker: true,
        factory: () => new SMAIndicator(20),
        matches: indicator => indicator instanceof SMAIndicator && !(indicator instanceof EmaSmaCrossIndicator)
    },
    {
        type: 'EMA',
        name: 'EMA',
        category: 'TECHNICAL',
        exportSource: 'ML1_CONFIG_D',
        showInPicker: true,
        factory: () => new EMAIndicator(20),
        matches: indicator => indicator instanceof EMAIndicator && !(indicator instanceof EmaSmaCrossIndicator)
    },
    {
        type: 'EMA_SMA_CROSS',
        name: 'EMA 10 & SMA 30 Cross (Alerts & Shapes)',
        category: 'TECHNICAL',
        exportSource: 'NONE',
        showInPicker: true,
        factory: () => new EmaSmaCrossIndicator(10, 30),
        matches: indicator => indicator instanceof EmaSmaCrossIndicator || indicator.id.includes('CROSS')
    },
    {
        type: 'VOL',
        name: 'Volume',
        category: 'TECHNICAL',
        exportSource: 'ML1_CONFIG_D',
        showInPicker: true,
        factory: () => new VolumeIndicator(),
        matches: indicator => indicator instanceof VolumeIndicator
    },
    {
        type: 'EXHAUST',
        name: 'Exhaustion (CCI)',
        category: 'TECHNICAL',
        exportSource: 'ML1_CONFIG_D',
        showInPicker: true,
        factory: () => new ExhaustionIndicator(),
        matches: indicator => indicator instanceof ExhaustionIndicator
    },
    {
        type: 'VCS_360',
        name: 'Volume Candle Size (360)',
        category: 'TECHNICAL',
        exportSource: 'ML1_CONFIG_D',
        showInPicker: true,
        factory: () => new VolumeCandleSizeIndicator(),
        matches: indicator => indicator instanceof VolumeCandleSizeIndicator
    },
    {
        type: 'CVD_PROXY',
        name: 'CVD (OHLCV Proxy)',
        category: 'TECHNICAL',
        exportSource: 'CATALOG_TEACHER',
        showInPicker: true,
        isCausalTeacher: true,
        factory: () => new CVDIndicator(),
        matches: indicator => indicator instanceof CVDIndicator,
        contractProfiles: [
            {
                name: 'Current + 5m',
                params: { displayMode: 'Ratio 20m (-1..+1)', timeframe: 'Current', showDivergenceMarkers: true },
                htfConfigs: [
                    { label: '5m', tfMs: 300_000, params: { displayMode: 'Ratio 20m (-1..+1)', timeframe: '5m', showDivergenceMarkers: true } }
                ],
                barCount: 240
            }
        ]
    },
    {
        type: 'VAM',
        name: 'Volatility Adjusted Mean (VAM)',
        category: 'TECHNICAL',
        exportSource: 'ML1_CONFIG_D',
        showInPicker: true,
        factory: () => new VolatilityAdjustedMeanIndicator(),
        matches: indicator => indicator instanceof VolatilityAdjustedMeanIndicator
    },
    {
        type: 'PHL_BOS_MSS',
        name: 'Protected Highs/Lows (BOS/MSS)',
        category: 'USER_TEACHER',
        exportSource: 'CATALOG_TEACHER',
        showInPicker: true,
        isCausalTeacher: true,
        factory: () => new ProtectedHighsLowsIndicator(),
        matches: indicator => indicator instanceof ProtectedHighsLowsIndicator,
        contractProfiles: [
            {
                name: 'StrictCBC PB + 0.40% Synth3',
                params: { timeframe: 'Current', phlPivotEngine: 'StrictCBC (PB)', largeCandleSplit: '0.40% (Synth3)' },
                htfConfigs: [
                    { label: '3m', tfMs: 180_000, params: { timeframe: '3m', phlPivotEngine: 'StrictCBC (PB)', largeCandleSplit: '0.40% (Synth3)' } },
                    { label: '5m', tfMs: 300_000, params: { timeframe: '5m', phlPivotEngine: 'StrictCBC (PB)', largeCandleSplit: '0.40% (Synth3)' } }
                ],
                barCount: 240,
                candleProfile: 'chronos'
            }
        ]
    },
    {
        type: 'DTFX_STRICTCBC_ZONES',
        name: 'DTFX Algo Zones (StrictCBC)',
        category: 'USER_TEACHER',
        exportSource: 'CATALOG_TEACHER',
        showInPicker: true,
        isCausalTeacher: true,
        factory: () => new DTFXStrictCBCIndicator(),
        matches: indicator => indicator instanceof DTFXStrictCBCIndicator,
        contractProfiles: [
            {
                name: 'StrictCBC PB + 0.40% Synth3',
                params: { timeframe: 'Current', v5PhlPivotEngine: 'StrictCBC (PB)', largeCandleSplit: '0.40% (Synth3)' },
                htfConfigs: [
                    { label: '3m', tfMs: 180_000, params: { timeframe: '3m', v5PhlPivotEngine: 'StrictCBC (PB)', largeCandleSplit: '0.40% (Synth3)' } },
                    { label: '5m', tfMs: 300_000, params: { timeframe: '5m', v5PhlPivotEngine: 'StrictCBC (PB)', largeCandleSplit: '0.40% (Synth3)' } }
                ],
                barCount: 240,
                candleProfile: 'chronos'
            }
        ]
    },
    {
        type: 'CHRONOS_V52_SYSTEM',
        name: 'Chronos V5.2 System [5m]',
        category: 'USER_TEACHER',
        exportSource: 'CATALOG_TEACHER',
        showInPicker: true,
        isCausalTeacher: true,
        factory: () => new ChronosV52SystemIndicator(),
        matches: indicator => indicator instanceof ChronosV52SystemIndicator,
        contractProfiles: [{
            name: 'StrictCBC PB + 0.40% Synth3',
            params: { phlPivotEngine: 'StrictCBC (PB)', largeCandleSplit: '0.40% (Synth3)' },
            htfConfigs: [{ label: '5m HTF', tfMs: 300_000, params: { phlPivotEngine: 'StrictCBC (PB)', largeCandleSplit: '0.40% (Synth3)' } }],
            barCount: 240,
            candleProfile: 'chronos'
        }]
    },
    {
        type: 'HTF_BOX',
        name: 'HTF Box',
        category: 'TECHNICAL',
        exportSource: 'NONE',
        showInPicker: true,
        factory: () => new HTFBoxIndicator(60),
        matches: indicator => indicator instanceof HTFBoxIndicator
    },
    {
        type: 'HTF_BIAS',
        name: 'HTF Bias',
        category: 'TECHNICAL',
        exportSource: 'NONE',
        showInPicker: true,
        factory: () => new HTFBiasIndicator(60),
        matches: indicator => indicator instanceof HTFBiasIndicator
    },
    {
        type: 'HTF_PROJ',
        name: 'HTF Projections',
        category: 'TECHNICAL',
        exportSource: 'NONE',
        showInPicker: true,
        factory: () => new HTFProjectionsIndicator('Custom', 21),
        matches: indicator => indicator instanceof HTFProjectionsIndicator
    },
    {
        type: 'STRICT_CBC_ZIGZAG',
        name: 'Strict CBC ZigZag',
        category: 'USER_TEACHER',
        exportSource: 'CATALOG_TEACHER',
        showInPicker: true,
        isCausalTeacher: true,
        factory: () => new StrictCBCZigZagIndicator(),
        matches: indicator => indicator instanceof StrictCBCZigZagIndicator,
        contractProfiles: [
            {
                name: 'Off',
                params: { timeframe: 'Current', largeCandleSplit: 'Off' },
                htfConfigs: [
                    { label: '3m', tfMs: 180_000, params: { timeframe: '3m', largeCandleSplit: 'Off' } },
                    { label: '5m', tfMs: 300_000, params: { timeframe: '5m', largeCandleSplit: 'Off' } }
                ],
                barCount: 140
            },
            {
                name: '0.40% Synth3',
                params: { timeframe: 'Current', largeCandleSplit: '0.40% (Synth3)' },
                htfConfigs: [{ label: '5m', tfMs: 300_000, params: { timeframe: '5m', largeCandleSplit: '0.40% (Synth3)' } }],
                barCount: 140
            }
        ]
    },
    {
        type: 'STRICT_CBC_WAVE',
        name: 'Strict CBC Wave',
        category: 'USER_TEACHER',
        exportSource: 'CATALOG_TEACHER',
        showInPicker: true,
        isCausalTeacher: true,
        factory: () => new StrictCBCWaveIndicator(),
        matches: indicator => indicator instanceof StrictCBCWaveIndicator,
        legacyAliases: ['STRICT_CBC_WAVE_TEST'],
        contractProfiles: [
            {
                name: 'Off',
                params: { timeframe: 'Current', largeCandleSplit: 'Off' },
                htfConfigs: [
                    { label: '3m', tfMs: 180_000, params: { timeframe: '3m', largeCandleSplit: 'Off' } },
                    { label: '5m', tfMs: 300_000, params: { timeframe: '5m', largeCandleSplit: 'Off' } }
                ],
                barCount: 140
            },
            {
                name: '0.40% Synth3',
                params: { timeframe: 'Current', largeCandleSplit: '0.40% (Synth3)' },
                htfConfigs: [{ label: '5m', tfMs: 300_000, params: { timeframe: '5m', largeCandleSplit: '0.40% (Synth3)' } }],
                barCount: 140
            }
        ]
    },
    {
        type: 'PERIOD_SEP',
        name: 'Period Separator',
        category: 'VISUAL',
        exportSource: 'NONE',
        showInPicker: false,
        factory: () => new PeriodSeparatorIndicator(),
        matches: indicator => indicator instanceof PeriodSeparatorIndicator
    },
    {
        type: 'MARKET_SESSIONS',
        name: 'Market Sessions',
        category: 'VISUAL',
        exportSource: 'NONE',
        showInPicker: false,
        factory: () => new MarketSessionsIndicator(),
        matches: indicator => indicator instanceof MarketSessionsIndicator,
        legacyAliases: ['LUX_SESSIONS']
    },
    {
        type: 'TEMPLATE_TEACHER',
        name: 'Template Causal Teacher',
        category: 'USER_TEACHER',
        exportSource: 'CATALOG_TEACHER',
        showInPicker: false,
        isCausalTeacher: true,
        factory: () => new TemplateTeacherIndicator(),
        matches: indicator => indicator instanceof TemplateTeacherIndicator,
        contractProfiles: [{
            name: 'Current + HTF',
            params: { timeframe: 'Current', fastPeriod: 5, slowPeriod: 12 },
            htfConfigs: [
                { label: '3m', tfMs: 180_000, params: { timeframe: '3m', fastPeriod: 4, slowPeriod: 9 } },
                { label: '5m', tfMs: 300_000, params: { timeframe: '5m', fastPeriod: 3, slowPeriod: 6 } }
            ],
            barCount: 180
        }]
    }
]);

export function getIndicatorCatalogEntry(
    type: string,
    catalog: readonly IndicatorCatalogEntry[] = INDICATOR_CATALOG
): IndicatorCatalogEntry | undefined {
    return catalog.find(entry => entry.type === type || entry.legacyAliases?.includes(type));
}
