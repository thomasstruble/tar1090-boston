// Injected by dev/devserver.py only (never deployed). Lets headless screenshots
// open UI states via the URL hash, e.g. /#settings, /#filters, /#columns, /#hover, /#light, /#train=Red
(function () {
    const acts = location.hash.replace('#', '').split(',').filter(Boolean);
    if (!acts.length) return;
    const wait = setInterval(function () {
        if (typeof loadFinished === 'undefined' || !loadFinished) return;
        clearInterval(wait);
        setTimeout(function () {
            for (const a of acts) {
                if (a === 'settings') jQuery('#settingsCog').trigger('click');
                if (a === 'filters') jQuery('#tabs').tabs('option', 'active', 1);
                if (a === 'columns') jQuery('#tabs').tabs('option', 'active', 2);
                if (a === 'light') toggles['darkMode'].toggle(false);
                if (a === 'nosidebar') toggles['sidebar_visible'].toggle(false);
                if (a === 'table') jQuery('#expand_sidebar_button').trigger('click');
                if (a.startsWith('train')) {
                    // select a live MBTA vehicle once data arrived: #train or #train=Red
                    const want = a.split('=')[1];
                    const pick = setInterval(function () {
                        const ids = Object.keys(transit.vehicles).filter(id => !want || transit.vehicles[id].info.route.startsWith(want));
                        if (!ids.length) return;
                        clearInterval(pick);
                        transitSelect(ids[0]);
                        OLMap.getView().setCenter(transit.vehicles[ids[0]].feature.getGeometry().getCoordinates());
                    }, 250);
                }
                if (a === 'hover') {
                    const p = g.planesOrdered.find(p => p.position && p.visible && !p.selected);
                    if (p) {
                        jQuery('head').append('<style>#highlighted_infoblock{left:300px!important;top:200px!important}</style>');
                        HighlightedPlane = p; refreshHighlighted();
                    }
                }
            }
        }, 400);
    }, 200);
})();
