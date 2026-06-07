/**
 * Real data policy helpers (Phase 1)
 * Never fabricate values — show empty states when data unavailable.
 */
(function (global) {
  'use strict';

  var EMPTY_LABEL = 'No live data available';

  function isEmpty(value) {
    if (value === null || value === undefined || value === '') return true;
    if (typeof value === 'number' && isNaN(value)) return true;
    if (Array.isArray(value) && value.length === 0) return true;
    if (typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length === 0) return true;
    return false;
  }

  function renderMetric(element, value, formatter) {
    if (!element) return false;
    if (isEmpty(value)) {
      element.textContent = EMPTY_LABEL;
      element.classList.add('tms-empty-state');
      element.removeAttribute('data-value');
      return false;
    }
    element.classList.remove('tms-empty-state');
    element.setAttribute('data-value', String(value));
    element.textContent = formatter ? formatter(value) : String(value);
    return true;
  }

  function renderList(container, items, renderItem, emptyLabel) {
    if (!container) return;
    emptyLabel = emptyLabel || EMPTY_LABEL;
    if (isEmpty(items)) {
      container.innerHTML = '<div class="tms-empty-state tms-empty-state--center">' + emptyLabel + '</div>';
      return;
    }
    container.innerHTML = items.map(renderItem).join('');
  }

  function renderHtmlOrEmpty(container, html, emptyLabel) {
    if (!container) return;
    emptyLabel = emptyLabel || EMPTY_LABEL;
    if (!html || !String(html).trim()) {
      container.innerHTML = '<div class="tms-empty-state tms-empty-state--center">' + emptyLabel + '</div>';
      return;
    }
    container.innerHTML = html;
  }

  /**
   * Animate a numeric counter from current displayed value to target.
   * Returns false if value is empty (shows empty label instead).
   */
  function animateCounter(element, value, options) {
    options = options || {};
    if (!element) return false;
    if (isEmpty(value)) {
      return renderMetric(element, null);
    }

    var target = Number(value);
    if (isNaN(target)) {
      return renderMetric(element, value, options.formatter);
    }

    element.classList.remove('tms-empty-state');
    var start = Number(element.getAttribute('data-value')) || 0;
    var duration = options.duration || 600;
    var formatter = options.formatter || function (v) { return Math.round(v).toString(); };
    var startTime = null;

    function step(ts) {
      if (!startTime) startTime = ts;
      var progress = Math.min((ts - startTime) / duration, 1);
      var eased = 1 - Math.pow(1 - progress, 3);
      var current = start + (target - start) * eased;
      element.textContent = formatter(current);
      if (progress < 1) {
        requestAnimationFrame(step);
      } else {
        element.setAttribute('data-value', String(target));
        element.textContent = formatter(target);
      }
    }

    requestAnimationFrame(step);
    return true;
  }

  function percent(value, decimals) {
    decimals = decimals === undefined ? 0 : decimals;
    if (isEmpty(value)) return null;
    return (Number(value) * 100).toFixed(decimals) + '%';
  }

  global.TMSData = {
    EMPTY_LABEL: EMPTY_LABEL,
    isEmpty: isEmpty,
    renderMetric: renderMetric,
    renderList: renderList,
    renderHtmlOrEmpty: renderHtmlOrEmpty,
    animateCounter: animateCounter,
    percent: percent,
  };
})(typeof window !== 'undefined' ? window : globalThis);
