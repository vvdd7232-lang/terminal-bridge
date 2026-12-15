/* Shared, platform-independent outline icons for the extension UI. */
(function (root) {
  'use strict';

  const PATHS = Object.freeze({
    bolt: 'M13 2 3 14h9l-1 8 10-12h-9l1-8Z',
    play: 'M6 3.5 19.5 12 6 20.5V3.5Z',
    copy: 'M9 9h10v10H9zM5 15V5h10',
    chat: 'M21 12a8 8 0 0 1-8 8H7l-4 3v-4.5A8 8 0 0 1 11 4h2a8 8 0 0 1 8 8Z',
    robot: 'M12 3v2M7 8h10a2 2 0 0 1 2 2v6a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2v-6a2 2 0 0 1 2-2Zm3 4v2.2m4-2.2v2.2M9 18v2m6-2v2',
    stop: 'M7 7h10v10H7z',
    image: 'M3 5h18v14H3zM3 15l5-5 6 6 3-3 4 4M8 9h.01',
    check: 'M20 6 9 17l-5-5',
    warn: 'M12 9.5v4m0 3.5h.01M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0Z',
    chevron: 'M9.5 6l6 6-6 6',
    eye: 'M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7Zm10 3a3 3 0 1 0 0-6 3 3 0 0 0 0 6Z',
    terminal: 'm4 17 6-6-6-6M12 19h8',
    server: 'M4 5h16v5H4zM4 14h16v5H4zM8 7.5h.01M8 16.5h.01',
    shield: 'M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6z',
    search: 'M11 19a8 8 0 1 0 0-16 8 8 0 0 0 0 16Zm10 2-4.35-4.35',
    sliders: 'M4 7h5M13 7h7M4 12h9M17 12h3M4 17h3M11 17h9M9 5v4M15 10v4M7 15v4',
    ruler: 'M3 15 15 3l6 6L9 21zM7 11l2 2m0-6 3 3m-1 3 2 2',
    bell: 'M6 8.5a6 6 0 0 1 12 0c0 5 2 6.5 2 6.5H4s2-1.5 2-6.5M10.5 20a1.8 1.8 0 0 0 3 0',
    palette: 'M12 3a9 9 0 1 0 0 18c1.4 0 2.5-1.1 2.5-2.5S13.4 16 12 16h-.6a1.8 1.8 0 0 1 0-3.6H16a4.5 4.5 0 0 0 4.5-4.5C20.5 5.6 16.7 3 12 3ZM8 8.5h.01M12 6.5h.01M16 9h.01',
    prompt: 'M4 5h16v14H4zM8 10l2 2.5-2 2.5m4.5 0h4',
    save: 'M5 3h11l3 3v15H5zM8 3v6h8V3M8 15h8v6H8z',
    undo: 'M3.5 10h8a5.5 5.5 0 0 1 0 11H8M3.5 10 8 5.5M3.5 10 8 14.5',
    download: 'M12 3.5v11m0 0 4-4m-4 4-4-4M4 19.5h16',
    upload: 'M12 20.5v-11m0 0 4 4m-4-4-4 4M4 4.5h16',
    plug: 'M9 3.5v5m6-5v5M6.5 8.5h11v3a5.5 5.5 0 0 1-11 0zM12 17v3.5',
    trophy: 'M7 4h10v4a5 5 0 0 1-10 0zM7 6H4.5a2.5 2.5 0 0 0 2.5 5M17 6h2.5a2.5 2.5 0 0 1-2.5 5M12 15v3.5M8.5 21h7M10 15h4',
    print: 'M7 9V4h10v5M7 18H5a2 2 0 0 1-2-2v-4a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v4a2 2 0 0 1-2 2h-2M7 14h10v6H7z',
    trash: 'M4 7h16M9.5 7V4.5h5V7M6.5 7l.8 13.5h9.4L17.5 7M10 11v6m4-6v6',
    lock: 'M6 10h12v10H6zM8.5 10V7a3.5 3.5 0 0 1 7 0v3M12 14v2',
    activity: 'M3 12h4l3-8 4 16 3-8h4',
    calendar: 'M4 6h16v15H4zM8 3v6m8-6v6M4 11h16',
    moon: 'M20 15.5A8 8 0 0 1 8.5 4 8.5 8.5 0 1 0 20 15.5Z',
    code: 'm8 7-5 5 5 5m8-10 5 5-5 5m-3-12-2 14',
    chart: 'M4 19V5m0 14h16M8 15l3-4 3 2 5-7',
    rocket: 'M14 4c2-2 5-2 6-2 0 1 0 4-2 6l-6 6-4-4 6-6ZM8 10l-4 1-2 4 6-1m6 0-1 6 4-2 1-4M8 16l-3 3m5-13 4 4',
    footsteps: 'M8 5c1.5 0 2 2 2 4S9 13 7.5 13 5 11.5 5 9s1-4 3-4Zm8 6c1.5 0 2 2 2 4s-1 4-2.5 4-2.5-1.5-2.5-4 1-4 3-4Z',
    target: 'M12 3v3m0 12v3M3 12h3m12 0h3M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8Z',
    sparkles: 'm12 3 1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8L12 3Zm7 12 .9 2.1L22 18l-2.1.9L19 21l-.9-2.1L16 18l2.1-.9L19 15Z',
    history: 'M3 12a9 9 0 1 0 3-6.7L3 8m0-5v5h5m4-1v5l3 2',
    pin: 'm16 3 5 5-3 1-4 4-1 4-2-2-5 5-1-1 5-5-2-2 4-1 4-4 1-3Z',
  });

  function create(name, extraClass) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('focusable', 'false');
    svg.setAttribute('class', 'ax-ico' + (extraClass ? ' ' + extraClass : ''));
    const pathData = PATHS[name];
    if (pathData) {
      const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      path.setAttribute('d', pathData);
      svg.appendChild(path);
    }
    return svg;
  }

  root.AXIcons = Object.freeze({ create, has: (name) => Object.prototype.hasOwnProperty.call(PATHS, name) });
})(typeof globalThis !== 'undefined' ? globalThis : window);
