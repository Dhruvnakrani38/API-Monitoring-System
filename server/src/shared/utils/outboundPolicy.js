import AppError from './AppError.js';

function approved(key, origin) {
    return (process.env[key] || '').split(',').some(value => value.trim() === origin);
}

// Recheck at execution time. Saved jobs predate the policy and templates can change URLs.
export function authorizeTarget(input, method, webhook = false) {
    let url;
    try {
        url = new URL(input);
    } catch {
        throw new AppError('Invalid monitoring URL', 400);
    }
    if (url.username || url.password || !['http:', 'https:'].includes(url.protocol)) {
        throw new AppError('Use an HTTP or HTTPS URL without embedded credentials', 400);
    }
    if (process.env.NODE_ENV !== 'production') {
        if (process.env.PW_LOCAL_ONLY === '1') {
            const allowed = webhook ? ['http://inbox:5070'] : ['http://demo:3002', 'http://api:5000'];
            if (!allowed.includes(url.origin)) throw new AppError('Destination outside the local stack', 403);
        }
        return;
    }
    const list = webhook ? 'PW_WEBHOOK_ORIGINS' : 'PW_CHECK_ORIGINS';
    const write = !webhook && !['GET', 'HEAD'].includes(method);
    if (url.protocol !== 'https:' || !approved(list, url.origin) || (write && !approved('PW_WRITE_ORIGINS', url.origin))) {
        throw new AppError('Destination or method is not approved for production', 403);
    }
}

export function monitoredFetch(url, options) {
    authorizeTarget(url, options.method);
    return fetch(url, { ...options, redirect: 'manual' });
}
