import { colorPicker } from './ColorPicker';

export interface TextAndTimeframeModalsContext {
    getActiveChart: () => any | null;
    syncTopBar: () => void;
    triggerAutoSave: () => void;
    onEditingTextChange?: (td: any) => void;
}

export interface TextAndTimeframeModalsController {
    openCustomTfModal: () => void;
    openTextEditor: (textDrawing: any) => void;
}

let cachedController: TextAndTimeframeModalsController | null = null;

export function initTextAndTimeframeModals(ctx: TextAndTimeframeModalsContext): TextAndTimeframeModalsController {
    if (cachedController) return cachedController;

    let currentEditingText: any = null;
    const setEditingText = (td: any) => {
        currentEditingText = td;
        ctx.onEditingTextChange?.(td);
    };

    // Custom Timeframe Modal
    const modalCustomTf = document.getElementById('custom-tf-modal') as HTMLDialogElement | null;
    const btnCloseCustomTf = document.getElementById('btn-close-custom-tf');
    const btnApplyCustomTf = document.getElementById('btn-apply-custom-tf');
    const inputTfVal = document.getElementById('input-custom-tf-val') as HTMLInputElement | null;
    const selectTfUnit = document.getElementById('select-custom-tf-unit') as HTMLSelectElement | null;

    btnCloseCustomTf?.addEventListener('click', () => modalCustomTf?.close());
    btnApplyCustomTf?.addEventListener('click', () => {
        const val = parseInt(inputTfVal?.value || '1', 10);
        const unit = selectTfUnit?.value || 'm';
        const chart = ctx.getActiveChart();
        if (val > 0 && chart) {
            const newTf = `${val}${unit}`;
            chart.switchTimeframe(newTf);
            modalCustomTf?.close();
            ctx.syncTopBar();
        }
    });

    // Text Tool Modal
    const modalText = document.getElementById('text-tool-modal') as HTMLDialogElement | null;
    const btnTextClose = document.getElementById('btn-text-close');
    const btnTextCancel = document.getElementById('btn-text-cancel');
    const btnTextOk = document.getElementById('btn-text-ok');

    const closeTextModal = () => {
        modalText?.close();
        setEditingText(null);
    };

    btnTextClose?.addEventListener('click', closeTextModal);
    btnTextCancel?.addEventListener('click', closeTextModal);

    btnTextOk?.addEventListener('click', () => {
        const td = currentEditingText;
        const chart = ctx.getActiveChart();
        if (td && chart) {
            const input = document.getElementById('text-input') as HTMLTextAreaElement;
            const checkBg = document.getElementById('check-text-bg') as HTMLInputElement;
            const checkBorder = document.getElementById('check-text-border') as HTMLInputElement;
            const checkWrap = document.getElementById('check-text-wrap') as HTMLInputElement;
            const selectSize = document.getElementById('select-text-size') as HTMLSelectElement;

            td.textContent = input.value;
            td.hasBackground = checkBg.checked;
            td.hasBorder = checkBorder.checked;
            td.textWrap = checkWrap.checked;
            td.fontSize = parseInt(selectSize.value, 10) || 16;

            chart.drawingManager.saveDrawing(td);
            chart.isDirty = true;
            ctx.triggerAutoSave();
        }
        closeTextModal();
    });

    // Bold
    document.getElementById('btn-text-bold')?.addEventListener('click', (e) => {
        const td = currentEditingText;
        const chart = ctx.getActiveChart();
        if (td) {
            td.isBold = !td.isBold;
            (e.currentTarget as HTMLElement).classList.toggle('active', td.isBold);
            if (chart) chart.isDirty = true;
        }
    });

    // Italic
    document.getElementById('btn-text-italic')?.addEventListener('click', (e) => {
        const td = currentEditingText;
        const chart = ctx.getActiveChart();
        if (td) {
            td.isItalic = !td.isItalic;
            (e.currentTarget as HTMLElement).classList.toggle('active', td.isItalic);
            if (chart) chart.isDirty = true;
        }
    });

    // Anchor
    document.getElementById('btn-text-anchor')?.addEventListener('click', (e) => {
        const td = currentEditingText;
        const chart = ctx.getActiveChart();
        if (td && chart) {
            td.isAnchored = !td.isAnchored;
            if (td.isAnchored) {
                td.anchorX = chart.renderer.timeToX(td.points[0].time);
                td.anchorY = chart.renderer.priceToY(td.points[0].price);
            }
            (e.currentTarget as HTMLElement).classList.toggle('active', td.isAnchored);
            chart.isDirty = true;
        }
    });

    // Lock
    document.getElementById('btn-text-lock')?.addEventListener('click', (e) => {
        const td = currentEditingText;
        if (td) {
            td.isLocked = !td.isLocked;
            (e.currentTarget as HTMLElement).classList.toggle('active', td.isLocked);
        }
    });

    // Delete
    document.getElementById('btn-text-delete')?.addEventListener('click', () => {
        const td = currentEditingText;
        const chart = ctx.getActiveChart();
        if (td && chart) {
            chart.drawingManager.drawings = chart.drawingManager.drawings.filter((d: any) => d !== td);
            chart.drawingManager.selectedDrawing = null;
            chart.isDirty = true;
            ctx.triggerAutoSave();
        }
        closeTextModal();
    });

    // Text Color picker trigger
    document.getElementById('btn-text-color')?.addEventListener('click', (e) => {
        const td = currentEditingText;
        if (!td) return;
        colorPicker.open({
            anchorElement: e.currentTarget as HTMLElement,
            initialColor: '#' + td.color.toString(16).padStart(6, '0'),
            showOpacity: false,
            onChange: (res) => {
                td.color = parseInt(res.color.replace('#', ''), 16);
                const chart = ctx.getActiveChart();
                if (chart) chart.isDirty = true;
            }
        });
    });

    // Background Color picker trigger
    document.getElementById('btn-text-bg-color')?.addEventListener('click', (e) => {
        const td = currentEditingText;
        const btn = e.currentTarget as HTMLElement;
        if (!td) return;
        colorPicker.open({
            anchorElement: btn,
            initialColor: '#' + td.bgColor.toString(16).padStart(6, '0'),
            showOpacity: true,
            onChange: (res) => {
                td.bgColor = parseInt(res.color.replace('#', ''), 16);
                td.bgAlpha = res.opacity;
                btn.style.backgroundColor = res.color;
                const chart = ctx.getActiveChart();
                if (chart) chart.isDirty = true;
            }
        });
    });

    // Border Color picker trigger
    document.getElementById('btn-text-border-color')?.addEventListener('click', (e) => {
        const td = currentEditingText;
        const btn = e.currentTarget as HTMLElement;
        if (!td) return;
        colorPicker.open({
            anchorElement: btn,
            initialColor: '#' + td.borderColor.toString(16).padStart(6, '0'),
            showOpacity: false,
            onChange: (res) => {
                td.borderColor = parseInt(res.color.replace('#', ''), 16);
                btn.style.backgroundColor = res.color;
                const chart = ctx.getActiveChart();
                if (chart) chart.isDirty = true;
            }
        });
    });

    const openCustomTfModal = () => {
        if (modalCustomTf && !modalCustomTf.open) {
            modalCustomTf.showModal();
        }
    };

    const openTextEditor = (textDrawing: any) => {
        setEditingText(textDrawing);
        if (!modalText) return;

        const input = document.getElementById('text-input') as HTMLTextAreaElement | null;
        const checkBg = document.getElementById('check-text-bg') as HTMLInputElement | null;
        const btnBgColor = document.getElementById('btn-text-bg-color') as HTMLElement | null;
        const checkBorder = document.getElementById('check-text-border') as HTMLInputElement | null;
        const btnBorderColor = document.getElementById('btn-text-border-color') as HTMLElement | null;
        const checkWrap = document.getElementById('check-text-wrap') as HTMLInputElement | null;
        const selectSize = document.getElementById('select-text-size') as HTMLSelectElement | null;
        const btnBold = document.getElementById('btn-text-bold');
        const btnItalic = document.getElementById('btn-text-italic');
        const btnLock = document.getElementById('btn-text-lock');
        const btnAnchor = document.getElementById('btn-text-anchor');

        if (input) input.value = textDrawing.textContent;
        if (checkBg) checkBg.checked = textDrawing.hasBackground;
        if (btnBgColor) btnBgColor.style.backgroundColor = '#' + textDrawing.bgColor.toString(16).padStart(6, '0');
        if (checkBorder) checkBorder.checked = textDrawing.hasBorder;
        if (btnBorderColor) btnBorderColor.style.backgroundColor = '#' + textDrawing.borderColor.toString(16).padStart(6, '0');
        if (checkWrap) checkWrap.checked = textDrawing.textWrap;
        if (selectSize) selectSize.value = String(textDrawing.fontSize);

        btnBold?.classList.toggle('active', textDrawing.isBold);
        btnItalic?.classList.toggle('active', textDrawing.isItalic);
        btnLock?.classList.toggle('active', textDrawing.isLocked);
        btnAnchor?.classList.toggle('active', textDrawing.isAnchored);

        if (!modalText.open) modalText.showModal();
        input?.focus();
    };

    cachedController = { openCustomTfModal, openTextEditor };
    return cachedController;
}
