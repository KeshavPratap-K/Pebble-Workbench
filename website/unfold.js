// The icon unfolds from a dot in the middle of the screen, waits, then lands at the top of the page:
// the way an event opens in the timeline of a Pebble. Without this script the page is simply there.
(() => {
    const root = document.documentElement;
    const logo = document.querySelector('.logo');
    const words = [...document.querySelectorAll('h1 span')];
    const START = 250, WAIT = 1300, LAND = 260, END = 500;

    // The lines of images/icon.svg: points on a 40 x 40 grid, closed, filled
    const LINES = [
        [[[9.5, 10], [6, 6.5], [2, 6.5], [2, 5.5]]],
        [[[6, 6.5], [6, 2.5], [5, 2.5]]],
        [[[16, 11], [18.6, 5.9]]],
        [[[22, 7.5], [24, 3.5], [18, 0.9], [16, 4.7]], true],
        [[[2, 14], [2, 24], [23, 24], [23, 14], [21, 10], [4, 10]], true],
        [[[7, 14], [10.2, 17], [7, 20]]],
        [[[13.5, 20], [18, 20]]],
    ].map(([points, shape]) => ({ points: points.map(p => p.map(a => 5 + 1.2 * a)), shape }));
    const SIZE = 40, WIDTH = 2.4;
    const POINTS = LINES.flatMap(line => line.points);

    const clamp = t => Math.max(0, Math.min(1, t));
    const mix = (a, b, t) => a + (b - a) * t;
    const ease = t => t < 0.5 ? 2 * t * t : 1 - 2 * (1 - t) ** 2;
    const out = t => 1 - (1 - clamp(t)) ** 3;
    const both = t => t < 0.5 ? 4 * t ** 3 : 1 - 4 * (1 - t) ** 3;

    /** The turn of each point, from 0 to 1: those with a low key leave first. */
    const turns = key => {
        const sorted = POINTS.map((p, i) => [key(p), i]).sort((a, b) => a[0] - b[0]);
        const turn = [];
        sorted.forEach(([, i], n) => { turn[i] = n / (POINTS.length - 1); });
        return turn;
    };

    /** Moves the points from one square to another, each in its turn, which takes the given share of the time. */
    const move = (from, to, t, turn, share) => POINTS.map((p, i) => {
        const k = ease(clamp((t - turn[i] * (1 - share)) / share));
        const size = mix(from[2], to[2], k) / SIZE;
        return [mix(from[0], to[0], k) + p[0] * size, mix(from[1], to[1], k) + p[1] * size];
    });

    const draw = (svg, points, width) => {
        let n = 0;
        svg.innerHTML = LINES.map(({ points: { length }, shape }) => {
            const line = points.slice(n, n += length).map(p => p.map(a => a.toFixed(2)).join(' ')).join('L');
            return `<path d="M${line}${shape ? 'Z' : ''}" fill="${shape ? '#fff' : 'none'}"/>`;
        }).join('');
        svg.setAttribute('stroke-width', width.toFixed(2));
    };

    const open = () => {
        const w = root.clientWidth, h = window.innerHeight;
        const unit = Math.min(w / 200, h / 228);
        const at = logo.getBoundingClientRect();
        const home = [at.left, at.top, at.width];
        const boxes = words.map(word => word.getBoundingClientRect());

        // The icon with the name below it, on one line if that fits
        const gap = boxes[0].height * 0.25;
        const wide = boxes.reduce((sum, box) => sum + box.width, gap);
        const oneLine = wide < w - 40;
        const big = 84 * unit;
        const textHeight = boxes[0].height * (oneLine ? 1 : words.length);
        const top = (h - big - textHeight) / 2;
        const middle = [(w - big) / 2, top, big];
        let x = (w - wide) / 2;
        const shifts = boxes.map((box, i) => {
            const left = oneLine ? x : (w - box.width) / 2;
            x += box.width + gap;
            return [left - box.left, top + big + (oneLine ? 0 : i * box.height) - box.top];
        });

        const dot = [w / 2, top + big * 0.6, 0];
        const around = turns(p => (Math.atan2(p[1] - 20, p[0] - 20) + 4.66 + 2 * Math.PI) % (2 * Math.PI));
        const toHome = Math.atan2(home[1] - middle[1], home[0] - middle[0]);
        const ahead = turns(p => -(p[0] * Math.cos(toHome) + p[1] * Math.sin(toHome)));

        const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        svg.setAttribute('class', 'unfold');
        svg.setAttribute('aria-hidden', 'true');
        document.body.append(svg);

        const place = (k, rise) => words.forEach((word, i) => {
            word.style.transform = `translate(${shifts[i][0] * (1 - k)}px, ${shifts[i][1] * (1 - k) + rise}px)`;
        });
        const frame = ms => {
            if (ms < WAIT) {
                const t = clamp(ms / 500);
                draw(svg, move(dot, middle, t, around, 0.35), mix(8, WIDTH * 84 / SIZE, ease(clamp(3 * t))) * unit);
                place(0, h * (1 - out((ms - 400) / 250)));
            } else {
                const t = clamp((ms - WAIT) / LAND);
                draw(svg, move(middle, home, t, ahead, 0.6), mix(big, home[2], t) * WIDTH / SIZE);
                place(both(clamp((ms - WAIT - 40) / 180)), 0);
                if (ms > WAIT + 120) root.classList.add('land');
            }
        };

        const events = ['wheel', 'touchstart', 'pointerdown', 'keydown', 'resize', 'scroll'];
        let request = 0, began = 0;
        const end = () => {
            cancelAnimationFrame(request);
            events.forEach(name => removeEventListener(name, end));
            svg.remove();
            words.forEach(word => { word.style.transform = ''; });
            root.classList.remove('opening', 'ready', 'land');
        };
        const next = now => {
            began ||= now;
            const ms = now - began - START;
            if (ms >= WAIT + END) return end();
            frame(Math.max(0, ms));
            request = requestAnimationFrame(next);
        };
        // Whoever wants to read on doesn't have to wait
        events.forEach(name => addEventListener(name, end, { passive: true }));
        frame(0);
        root.classList.add('ready');
        request = requestAnimationFrame(next);
    };

    if (!root.classList.contains('opening')) return;
    const timeout = new Promise(done => { setTimeout(done, 1500); });
    Promise.race([Promise.all([document.fonts.load('700 1em "Barlow Condensed"'), logo.decode()]), timeout])
        .catch(() => {})
        .then(() => scrollY > 0 ? root.classList.remove('opening') : open())
        .catch(() => root.classList.remove('opening', 'land'));
})();
