import type { BaseIndicator } from './Indicator';
import { 
    SMAIndicator, EMAIndicator, VolumeIndicator, 
    ExhaustionIndicator, HTFBoxIndicator, HTFBiasIndicator, 
    HTFProjectionsIndicator, ZigZag123Indicator, CBCFlipIndicator,
    PeriodSeparatorIndicator, MarketSessionsIndicator,
    MarketStructurePullbackZonesIndicator, PullbackDoubleTopBottomIndicator,
    StrictCBCPullbackZonesIndicator, EmaSmaCrossIndicator,
    StrictCBCZigZagIndicator,
    VolumeCandleSizeIndicator,
    VolatilityAdjustedMeanIndicator,
    ProtectedHighsLowsIndicator,
    DTFXStrictCBCIndicator,
    ChronosV52SystemIndicator,
    TemplateTeacherIndicator
} from './plugins';

export interface SavedIndicatorState {
    type: string;
    visible: boolean;
    params: Record<string, any>;
}

export class IndicatorRegistry {
    public static serialize(ind: BaseIndicator): SavedIndicatorState {
        let type = 'UNKNOWN';
        if (ind instanceof SMAIndicator) type = 'SMA';
        else if (ind instanceof EMAIndicator) type = 'EMA';
        else if (ind instanceof EmaSmaCrossIndicator) type = 'EMA_SMA_CROSS';
        else if (ind instanceof VolumeIndicator) type = 'VOL';
        else if (ind instanceof ExhaustionIndicator) type = 'EXHAUST';
        else if (ind instanceof HTFBoxIndicator) type = 'HTF_BOX';
        else if (ind instanceof HTFBiasIndicator) type = 'HTF_BIAS';
        else if (ind instanceof HTFProjectionsIndicator) type = 'HTF_PROJ';
        else if (ind instanceof ZigZag123Indicator) type = 'ZZ123';
        else if (ind instanceof CBCFlipIndicator) type = 'CBC_FLIP';
        else if (ind instanceof PeriodSeparatorIndicator) type = 'PERIOD_SEP';
        else if (ind instanceof MarketSessionsIndicator) type = 'MARKET_SESSIONS';
        else if (ind instanceof StrictCBCPullbackZonesIndicator) type = 'STRICT_CBC_PULLBACK';
        else if (ind instanceof StrictCBCZigZagIndicator) type = 'STRICT_CBC_ZIGZAG';
        else if (ind instanceof VolumeCandleSizeIndicator) type = 'VCS_360';
        else if (ind instanceof VolatilityAdjustedMeanIndicator) type = 'VAM';
        else if (ind instanceof ProtectedHighsLowsIndicator) type = 'PHL_BOS_MSS';
        else if (ind instanceof DTFXStrictCBCIndicator) type = 'DTFX_STRICTCBC_ZONES';
        else if (ind instanceof ChronosV52SystemIndicator) type = 'CHRONOS_V52_SYSTEM';
        else if (ind instanceof TemplateTeacherIndicator) type = 'TEMPLATE_TEACHER';
        else if (ind instanceof MarketStructurePullbackZonesIndicator) type = 'PULLBACK_ZONES';
        else if (ind instanceof PullbackDoubleTopBottomIndicator) type = 'MS_PULLBACK_DTDB';

        const params: Record<string, any> = {};
        ind.params.forEach(p => { params[p.id] = p.value; });

        return { type, visible: ind.visible, params };
    }

    public static deserialize(state: SavedIndicatorState): BaseIndicator | null {
        let ind: BaseIndicator | null = null;
        switch (state.type) {
            case 'SMA': ind = new SMAIndicator(); break;
            case 'EMA': ind = new EMAIndicator(); break;
            case 'EMA_SMA_CROSS': ind = new EmaSmaCrossIndicator(); break;
            case 'VOL': ind = new VolumeIndicator(); break;
            case 'EXHAUST': ind = new ExhaustionIndicator(); break;
            case 'HTF_BOX': ind = new HTFBoxIndicator(); break;
            case 'HTF_BIAS': ind = new HTFBiasIndicator(); break;
            case 'HTF_PROJ': ind = new HTFProjectionsIndicator(); break;
            case 'ZZ123': ind = new ZigZag123Indicator(); break;
            case 'CBC_FLIP': ind = new CBCFlipIndicator(); break;
            case 'PERIOD_SEP': ind = new PeriodSeparatorIndicator(); break;
            case 'MARKET_SESSIONS':
            case 'LUX_SESSIONS': ind = new MarketSessionsIndicator(); break;
            case 'PULLBACK_ZONES':
            case 'MS_PULLBACK_ZONES': ind = new MarketStructurePullbackZonesIndicator(); break;
            case 'MS_PULLBACK_DTDB':
            case 'PULLBACK_DTDB': ind = new PullbackDoubleTopBottomIndicator(); break;
            case 'STRICT_CBC_PULLBACK':
            case 'STRICT_CBC_PULLBACK_ZONES': ind = new StrictCBCPullbackZonesIndicator(); break;
            case 'STRICT_CBC_ZIGZAG': ind = new StrictCBCZigZagIndicator(); break;
            case 'VCS_360': ind = new VolumeCandleSizeIndicator(); break;
            case 'VAM': ind = new VolatilityAdjustedMeanIndicator(); break;
            case 'PHL_BOS_MSS': ind = new ProtectedHighsLowsIndicator(); break;
            case 'DTFX_STRICTCBC_ZONES': ind = new DTFXStrictCBCIndicator(); break;
            case 'CHRONOS_V52_SYSTEM': ind = new ChronosV52SystemIndicator(); break;
            case 'TEMPLATE_TEACHER': ind = new TemplateTeacherIndicator(); break;
        }

        if (ind) {
            ind.visible = state.visible ?? true;
            if (state.params) ind.updateParams(state.params);
        }
        return ind;
    }
}