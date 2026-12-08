(function() {
    var wf = function(value) {
        var bridge = window.__tiangong_bridge;
        if (bridge && bridge._toWellFormed) return bridge._toWellFormed(value);
        var s = String(value || '');
        return typeof s.toWellFormed === 'function' ? s.toWellFormed() : s;
    };
    try {
        return {
            document_id: wf(window.__tiangong_document_id),
            ready_state: wf(document.readyState),
            url: wf(window.location.href),
            title: wf(document.title),
            has_content: !!(
                document.body &&
                String(document.body.innerText || '').trim().length > 0
            ),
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
            has_content: false,
            internal_error: false
        };
    }
})()
