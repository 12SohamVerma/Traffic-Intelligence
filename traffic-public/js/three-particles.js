/**
 * Three.js Particle Background & City Grid (Phase 10)
 * Fullscreen background animation reacting to congestion, emergencies, and active cameras.
 */
(function (global) {
  'use strict';

  var scene, camera, renderer, particleSystem;
  var particleCount = 200;
  var speedMultiplier = 1.0;

  function initThree() {
    if (document.getElementById('threeCanvas')) return;

    var container = document.createElement('div');
    container.id = 'threeContainer';
    container.style.position = 'fixed';
    container.style.top = '0';
    container.style.left = '0';
    container.style.width = '100vw';
    container.style.height = '100vh';
    container.style.zIndex = '-1';
    container.style.pointerEvents = 'none';
    container.style.opacity = '0.35';
    document.body.appendChild(container);

    scene = new THREE.Scene();
    camera = new THREE.PerspectiveCamera(60, window.innerWidth / window.innerHeight, 1, 1000);
    camera.position.z = 500;

    renderer = new THREE.WebGLRenderer({ alpha: true, antialias: true });
    renderer.setSize(window.innerWidth, window.innerHeight);
    renderer.setPixelRatio(window.devicePixelRatio || 1);
    renderer.domElement.id = 'threeCanvas';
    container.appendChild(renderer.domElement);

    // Create city grid particle points
    var geometry = new THREE.BufferGeometry();
    var positions = new Float32Array(particleCount * 3);
    var colors = new Float32Array(particleCount * 3);

    for (var i = 0; i < particleCount; i++) {
      // Grid distribution with depth
      positions[i * 3] = (Math.random() - 0.5) * 1000;
      positions[i * 3 + 1] = (Math.random() - 0.5) * 1000;
      positions[i * 3 + 2] = (Math.random() - 0.5) * 1000;

      colors[i * 3] = 0.23; // #168BFF base
      colors[i * 3 + 1] = 0.51;
      colors[i * 3 + 2] = 0.96;
    }

    geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    geometry.setAttribute('color', new THREE.BufferAttribute(colors, 3));

    var material = new THREE.PointsMaterial({
      size: 6,
      vertexColors: true,
      transparent: true,
      opacity: 0.8,
      blending: THREE.AdditiveBlending,
      depthWrite: false
    });

    particleSystem = new THREE.Points(geometry, material);
    scene.add(particleSystem);

    window.addEventListener('resize', onWindowResize);
    animate();
    
    // Periodically update parameters based on traffic platform state
    setInterval(updateReactionParameters, 3000);
  }

  function onWindowResize() {
    camera.aspect = window.innerWidth / window.innerHeight;
    camera.updateProjectionMatrix();
    renderer.setSize(window.innerWidth, window.innerHeight);
  }

  function updateReactionParameters() {
    var congestion = 0.2;
    var emergencies = 0;
    var activeCams = 3;

    if (global.TMSSpatial && TMSSpatial.getState) {
      var spState = TMSSpatial.getState();
      activeCams = spState.cameras ? spState.cameras.length : 3;
      if (spState.combined) {
        var comb = spState.combined;
        emergencies = comb.priorityVehicles ? comb.priorityVehicles.length : 0;
        if (comb.summary && comb.summary.avgCongestion != null) {
          congestion = Number(comb.summary.avgCongestion);
        }
      }
    } else if (global.localStorage) {
      var cachedCombined = localStorage.getItem('tms_last_combined_data');
      if (cachedCombined) {
        try {
          var d = JSON.parse(cachedCombined);
          emergencies = d.priorityVehicles ? d.priorityVehicles.length : 0;
          if (d.summary && d.summary.avgCongestion != null) {
            congestion = Number(d.summary.avgCongestion);
          }
        } catch (_) {}
      }
    }

    // Reaction parameters
    speedMultiplier = 0.5 + congestion * 3.5;

    var colors = particleSystem.geometry.attributes.color.array;
    var targetR = 0.23, targetG = 0.51, targetB = 0.96;

    if (emergencies > 0) {
      // Neon Red alert color state
      targetR = 0.93;
      targetG = 0.15;
      targetB = 0.27;
    } else if (congestion > 0.7) {
      // Danger Orange/Red
      targetR = 0.94;
      targetG = 0.27;
      targetB = 0.27;
    } else if (congestion > 0.45) {
      // Warning Yellow/Orange
      targetR = 0.96;
      targetG = 0.62;
      targetB = 0.04;
    } else {
      // Safe Cyan/Blue
      targetR = 0.02;
      targetG = 0.71;
      targetB = 0.83;
    }

    for (var i = 0; i < particleCount; i++) {
      colors[i * 3] += (targetR - colors[i * 3]) * 0.1;
      colors[i * 3 + 1] += (targetG - colors[i * 3 + 1]) * 0.1;
      colors[i * 3 + 2] += (targetB - colors[i * 3 + 2]) * 0.1;
    }
    particleSystem.geometry.attributes.color.needsUpdate = true;
    particleSystem.material.size = Math.min(12, 4 + activeCams * 0.8);
  }

  function animate() {
    requestAnimationFrame(animate);

    particleSystem.rotation.y += 0.0015 * speedMultiplier;
    particleSystem.rotation.x += 0.0006 * speedMultiplier;

    var positions = particleSystem.geometry.attributes.position.array;
    for (var i = 0; i < particleCount; i++) {
      positions[i * 3 + 1] += Math.sin(Date.now() * 0.001 + i) * 0.15 * speedMultiplier;
    }
    particleSystem.geometry.attributes.position.needsUpdate = true;

    renderer.render(scene, camera);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', function () {
      if (global.THREE) initThree();
    });
  } else {
    if (global.THREE) {
      initThree();
    } else {
      var checkInterval = setInterval(function () {
        if (global.THREE) {
          initThree();
          clearInterval(checkInterval);
        }
      }, 500);
    }
  }

})(typeof window !== 'undefined' ? window : globalThis);
