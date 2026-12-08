(function() {
    var wf = function(value) {
        var bridge = window.__tiangong_bridge;
        if (bridge && bridge._toWellFormed) return bridge._toWellFormed(value);
        var s = String(value || '');
        return typeof s.toWellFormed === 'function' ? s.toWellFormed() : s;
    };
    try {
        var bridge = window.__tiangong_bridge;
        var page = bridge && bridge.getFullText
            ? bridge.getFullText(12000)
            : {
                title: document.title || '',
                url: window.location.href || '',
                text: ''
            };
        var text = wf(page.text);
        return {
            document_id: wf(window.__tiangong_document_id),
            ready_state: wf(document.readyState),
            url: wf(page.url || window.location.href),
            title: wf(page.title || document.title),
            text: text,
            has_content: text.trim().length > 0,
            internal_error: !!(
                document.documentElement &&
                document.documentElement.getAttribute('data-tiangong-navigation-error') === 'true'
            )
        };
    } catch (error) {
        return {
            document_id: '',
            ready_state: '',
            url: '',
            title: '',
            text: '',
            has_content: false,
            internal_error: false
        };
    }
})()
