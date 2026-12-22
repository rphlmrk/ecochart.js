import { favoritesManager } from '../data/FavoritesManager';

export interface SymbolSearchModalContext {
    getActiveChart: () => any | null;
    syncTopBar: () => void;
    triggerAutoSave: () => void;
}

export interface SymbolSearchModalController {
    openModal: () => Promise<void>;
}

let cachedController: SymbolSearchModalController | null = null;

export function initSymbolSearchModal(ctx: SymbolSearchModalContext): SymbolSearchModalController {
    if (cachedController) return cachedController;

    const modalSymbol = document.getElementById('symbol-modal') as HTMLDialogElement | null;
    const inputSearch = document.getElementById('symbol-search-input') as HTMLInputElement | null;
    const btnClearSearch = document.getElementById('btn-search-clear') as HTMLButtonElement | null;
    const listContainer = document.getElementById('symbol-list');
    const btnCloseSymbol = document.getElementById('btn-symbol-modal-close');
    const matchCountLabel = document.getElementById('symbol-match-count');
    const tabButtons = document.querySelectorAll('.symbol-tab-btn');

    let allSymbols: Array<{ symbol: string; baseAsset: string; quoteAsset: string }> = [];
    let tickerMap: Record<string, { lastPrice: number; changePct: number; quoteVolume: number }> = {};
    let filteredSymbols: Array<{ symbol: string; baseAsset: string; quoteAsset: string }> = [];
    let activeTab: 'all' | 'favorites' | 'volume' = 'all';
    let selectedIndex = 0;
    let renderedBatchCount = 50;

    let sortField: 'symbol' | 'change' | 'volume' = 'volume';
    let sortDirection: 'asc' | 'desc' = 'desc';

    const colSortSymbol = document.getElementById('col-sort-symbol');
    const colSortChange = document.getElementById('col-sort-change');
    const colSortVolume = document.getElementById('col-sort-volume');
    const arrowSortSymbol = document.getElementById('arrow-sort-symbol');
    const arrowSortChange = document.getElementById('arrow-sort-change');
    const arrowSortVolume = document.getElementById('arrow-sort-volume');

    const formatVolume = (vol: number): string => {
        if (vol >= 1_000_000_000) return `$${(vol / 1_000_000_000).toFixed(2)}B`;
        if (vol >= 1_000_000) return `$${(vol / 1_000_000).toFixed(2)}M`;
        if (vol >= 1_000) return `$${(vol / 1_000).toFixed(1)}K`;
        return `$${vol.toFixed(0)}`;
    };

    const updateHeaderIndicators = () => {
        colSortSymbol?.classList.remove('active');
        colSortChange?.classList.remove('active');
        colSortVolume?.classList.remove('active');
        if (arrowSortSymbol) arrowSortSymbol.textContent = '↕';
        if (arrowSortChange) arrowSortChange.textContent = '↕';
        if (arrowSortVolume) arrowSortVolume.textContent = '↕';

        const arrowChar = sortDirection === 'asc' ? '▲' : '▼';
        if (sortField === 'symbol') {
            colSortSymbol?.classList.add('active');
            if (arrowSortSymbol) arrowSortSymbol.textContent = arrowChar;
        } else if (sortField === 'change') {
            colSortChange?.classList.add('active');
            if (arrowSortChange) arrowSortChange.textContent = arrowChar;
        } else if (sortField === 'volume') {
            colSortVolume?.classList.add('active');
            if (arrowSortVolume) arrowSortVolume.textContent = arrowChar;
        }
    };

    const renderSymbolList = () => {
        if (!listContainer) return;
        listContainer.innerHTML = '';

        if (filteredSymbols.length === 0) {
            const emptyMsg = activeTab === 'favorites' && !(inputSearch?.value || '').trim()
                ? 'No starred symbols yet.<br><span style="font-size: 11px; opacity: 0.7;">Click ☆ to pin favorite pairs here.</span>'
                : 'No matching USDT pairs found';
            listContainer.innerHTML = `<div style="padding: 32px 16px; text-align: center; color: #787B86; font-size: 13px; line-height: 1.6;">${emptyMsg}</div>`;
            if (matchCountLabel) matchCountLabel.textContent = 'Showing 0 results';
            return;
        }

        const activeSymbol = ctx.getActiveChart()?.currentSymbol || '';
        const countToRender = Math.min(filteredSymbols.length, renderedBatchCount);

        for (let i = 0; i < countToRender; i++) {
            const item = filteredSymbols[i];
            const isFav = favoritesManager.isFavorite(item.symbol);
            const isCurrent = item.symbol === activeSymbol;
            const ticker = tickerMap[item.symbol];

            const row = document.createElement('div');
            row.className = `symbol-item ${i === selectedIndex ? 'selected' : ''}`;
            row.dataset.index = String(i);
            row.style.cssText = 'display: grid; grid-template-columns: 1fr 100px 90px; align-items: center; gap: 8px; padding: 7px 16px; cursor: pointer; user-select: none; border-left: 3px solid transparent;';
            if (isCurrent) {
                row.style.background = 'rgba(41, 98, 255, 0.08)';
                row.style.borderLeftColor = 'var(--chart-accent, #2962FF)';
            }

            const leftDiv = document.createElement('div');
            leftDiv.style.cssText = 'display: flex; align-items: center; gap: 8px; min-width: 0;';

            const starBtn = document.createElement('button');
            starBtn.className = `symbol-star-btn ${isFav ? 'starred' : ''}`;
            starBtn.textContent = isFav ? '★' : '☆';
            starBtn.title = isFav ? 'Unstar' : 'Star';
            starBtn.onclick = (e) => {
                e.stopPropagation();
                const nowFav = favoritesManager.toggleFavorite(item.symbol);
                starBtn.textContent = nowFav ? '★' : '☆';
                starBtn.classList.toggle('starred', nowFav);
                ctx.syncTopBar();
                ctx.triggerAutoSave();
                if (activeTab === 'favorites') {
                    filterAndSortList();
                }
            };
            leftDiv.appendChild(starBtn);

            const avatar = document.createElement('div');
            avatar.className = 'coin-badge';
            avatar.textContent = item.baseAsset.slice(0, 3);
            leftDiv.appendChild(avatar);

            const nameDiv = document.createElement('div');
            nameDiv.style.cssText = 'display: flex; flex-direction: column; min-width: 0;';
            nameDiv.innerHTML = `
                <div style="display: flex; align-items: center; gap: 6px;">
                    <span style="font-weight: 700; color: var(--chart-text, #D1D4DC); font-size: 13px;">${item.symbol}</span>
                    <span class="badge-spot">SPOT</span>
                </div>
                <span style="font-size: 11px; color: #787B86; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">${item.baseAsset}</span>
            `;
            leftDiv.appendChild(nameDiv);
            row.appendChild(leftDiv);

            const changeDiv = document.createElement('div');
            changeDiv.style.cssText = 'text-align: right; font-variant-numeric: tabular-nums; font-size: 12px; font-weight: 600;';
            if (ticker) {
                const sign = ticker.changePct >= 0 ? '+' : '';
                const color = ticker.changePct >= 0 ? 'var(--chart-bull, #26A69A)' : 'var(--chart-bear, #EF5350)';
                changeDiv.style.color = color;
                changeDiv.textContent = `${sign}${ticker.changePct.toFixed(2)}%`;
            } else {
                changeDiv.style.color = '#787B86';
                changeDiv.textContent = '—';
            }
            row.appendChild(changeDiv);

            const volDiv = document.createElement('div');
            volDiv.style.cssText = 'text-align: right; font-variant-numeric: tabular-nums; font-size: 11px; color: var(--chart-text, #D1D4DC); opacity: 0.85;';
            volDiv.textContent = ticker ? formatVolume(ticker.quoteVolume) : '—';
            row.appendChild(volDiv);

            row.addEventListener('click', () => {
                ctx.getActiveChart()?.switchSymbol(item.symbol);
                ctx.syncTopBar();
                modalSymbol?.close();
            });

            listContainer.appendChild(row);
        }

        if (matchCountLabel) {
            matchCountLabel.textContent = `Showing ${countToRender} of ${filteredSymbols.length} pairs`;
        }
    };

    const filterAndSortList = () => {
        const query = (inputSearch?.value || '').trim().toUpperCase();

        let list = allSymbols;
        if (query) {
            list = list.filter(s => s.symbol.includes(query) || s.baseAsset.toUpperCase().includes(query));
        }
        if (activeTab === 'favorites') {
            list = list.filter(s => favoritesManager.isFavorite(s.symbol));
        }

        list = [...list].sort((a, b) => {
            let comparison = 0;
            if (sortField === 'symbol') {
                comparison = a.symbol.localeCompare(b.symbol);
            } else if (sortField === 'change') {
                const valA = tickerMap[a.symbol]?.changePct ?? -Infinity;
                const valB = tickerMap[b.symbol]?.changePct ?? -Infinity;
                comparison = valA - valB;
            } else if (sortField === 'volume') {
                const valA = tickerMap[a.symbol]?.quoteVolume ?? 0;
                const valB = tickerMap[b.symbol]?.quoteVolume ?? 0;
                comparison = valA - valB;
            }
            return sortDirection === 'asc' ? comparison : -comparison;
        });

        filteredSymbols = list;
        selectedIndex = 0;
        renderedBatchCount = 50;
        renderSymbolList();
    };

    const handleSortClick = (field: 'symbol' | 'change' | 'volume') => {
        if (sortField === field) {
            sortDirection = sortDirection === 'asc' ? 'desc' : 'asc';
        } else {
            sortField = field;
            sortDirection = field === 'symbol' ? 'asc' : 'desc';
        }
        updateHeaderIndicators();
        filterAndSortList();
    };

    colSortSymbol?.addEventListener('click', () => handleSortClick('symbol'));
    colSortChange?.addEventListener('click', () => handleSortClick('change'));
    colSortVolume?.addEventListener('click', () => handleSortClick('volume'));

    listContainer?.addEventListener('scroll', () => {
        if (!listContainer) return;
        const scrollBottom = listContainer.scrollHeight - listContainer.scrollTop - listContainer.clientHeight;
        if (scrollBottom < 80 && renderedBatchCount < filteredSymbols.length) {
            renderedBatchCount += 30;
            renderSymbolList();
        }
    });

    tabButtons.forEach(btn => {
        btn.addEventListener('click', () => {
            tabButtons.forEach(b => b.classList.remove('active'));
            btn.classList.add('active');
            activeTab = (btn as HTMLElement).dataset.tab as 'all' | 'favorites' | 'volume';

            if (activeTab === 'volume') {
                sortField = 'volume';
                sortDirection = 'desc';
                updateHeaderIndicators();
            }
            filterAndSortList();
        });
    });

    inputSearch?.addEventListener('input', (e) => {
        const val = (e.target as HTMLInputElement).value;
        if (btnClearSearch) {
            btnClearSearch.style.display = val.length > 0 ? 'inline-block' : 'none';
        }
        filterAndSortList();
    });

    btnClearSearch?.addEventListener('click', () => {
        if (inputSearch) {
            inputSearch.value = '';
            inputSearch.focus();
        }
        btnClearSearch.style.display = 'none';
        filterAndSortList();
    });

    const updateActiveSelection = () => {
        const rows = listContainer?.querySelectorAll('.symbol-item');
        if (!rows) return;
        rows.forEach((r, idx) => {
            if (idx === selectedIndex) {
                r.classList.add('selected');
                r.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
            } else {
                r.classList.remove('selected');
            }
        });
    };

    modalSymbol?.addEventListener('keydown', (e) => {
        if (filteredSymbols.length === 0) return;

        if (e.key === 'ArrowDown') {
            e.preventDefault();
            selectedIndex = Math.min(filteredSymbols.length - 1, selectedIndex + 1);
            updateActiveSelection();
        } else if (e.key === 'ArrowUp') {
            e.preventDefault();
            selectedIndex = Math.max(0, selectedIndex - 1);
            updateActiveSelection();
        } else if (e.key === 'Enter') {
            e.preventDefault();
            const chosen = filteredSymbols[selectedIndex];
            if (chosen) {
                ctx.getActiveChart()?.switchSymbol(chosen.symbol);
                ctx.syncTopBar();
                modalSymbol?.close();
            }
        }
    });

    btnCloseSymbol?.addEventListener('click', () => modalSymbol?.close());

    const openModal = async () => {
        if (modalSymbol && !modalSymbol.open) {
            modalSymbol.showModal();
        }
        if (inputSearch) {
            inputSearch.value = '';
            inputSearch.focus();
        }
        if (btnClearSearch) btnClearSearch.style.display = 'none';

        const activeChart = ctx.getActiveChart();
        if (activeChart) {
            const [symbols, tickers] = await Promise.all([
                allSymbols.length === 0 ? activeChart.network.fetchTradableSymbols() : Promise.resolve(allSymbols),
                activeChart.network.fetch24hTickers()
            ]);
            allSymbols = symbols;
            tickerMap = tickers;
        }

        updateHeaderIndicators();
        filterAndSortList();
    };

    cachedController = { openModal };
    return cachedController;
}
