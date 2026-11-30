(function () {
  'use strict';

  const MUNICIPALITIES_API = 'https://servicodados.ibge.gov.br/api/v1/localidades/estados/33/municipios';
  const OVERPASS_API = 'https://overpass-api.de/api/interpreter';
  const ALL_MUNICIPALITIES = 'Todos os municípios';
  const ALL_NEIGHBORHOODS = 'Todos os bairros';
  const NEIGHBORHOOD_CACHE_PREFIX = 'urbaneye_osm_neighborhoods_v1_';
  let municipalitiesRequest = null;
  let neighborhoodRequestId = 0;
  let neighborhoodRequestController = null;

  function normalizePlaceName(value) {
    return String(value || '')
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .trim()
      .toLocaleLowerCase('pt-BR');
  }

  function getMunicipalities() {
    if (!municipalitiesRequest) {
      municipalitiesRequest = fetch(MUNICIPALITIES_API)
        .then(response => {
          if (!response.ok) throw new Error(`IBGE retornou HTTP ${response.status}`);
          return response.json();
        })
        .then(data => {
          if (!Array.isArray(data)) throw new Error('A resposta do IBGE não contém uma lista de municípios.');
          const names = data
            .map(item => item && typeof item.nome === 'string' ? item.nome.trim() : '')
            .filter(Boolean);
          if (!names.length) throw new Error('A resposta do IBGE não contém municípios válidos.');
          return Array.from(new Set(names)).sort((a, b) => a.localeCompare(b, 'pt-BR'));
        })
        .catch(error => {
          municipalitiesRequest = null;
          throw error;
        });
    }
    return municipalitiesRequest;
  }

  function readNeighborhoodCache(municipality) {
    try {
      const cache = JSON.parse(sessionStorage.getItem(NEIGHBORHOOD_CACHE_PREFIX + municipality) || 'null');
      if (!cache || !Array.isArray(cache.names) || cache.expiresAt <= Date.now()) return null;
      return cache.names;
    } catch (error) {
      console.warn('Não foi possível ler o cache local de bairros do OpenStreetMap:', error);
      return null;
    }
  }

  function writeNeighborhoodCache(municipality, names) {
    try {
      sessionStorage.setItem(NEIGHBORHOOD_CACHE_PREFIX + municipality, JSON.stringify({
        names,
        expiresAt: Date.now() + 7 * 24 * 60 * 60 * 1000
      }));
    } catch (error) {
      console.warn('Não foi possível salvar o cache local de bairros do OpenStreetMap:', error);
    }
  }

  async function fetchNeighborhoods(municipality, signal) {
    const cachedNames = readNeighborhoodCache(municipality);
    if (cachedNames) return cachedNames;

    const queryMunicipality = municipality.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    const query = `[out:json][timeout:45];area["ISO3166-2"="BR-RJ"]["admin_level"="4"]->.state;relation["boundary"="administrative"]["admin_level"="8"]["name"="${queryMunicipality}"](area.state)->.municipality;.municipality map_to_area -> .municipalityArea;(nwr["place"~"^(neighbourhood|suburb|quarter)$"](area.municipalityArea);relation["boundary"="administrative"]["admin_level"="10"](area.municipalityArea););out center tags;`;
    const response = await fetch(OVERPASS_API, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' },
      body: `data=${encodeURIComponent(query)}`,
      signal
    });
    if (!response.ok) throw new Error(`OpenStreetMap Overpass retornou HTTP ${response.status}`);

    const data = await response.json();
    if (!Array.isArray(data.elements) || data.remark) {
      throw new Error(data.remark || 'A resposta do OpenStreetMap não contém elementos válidos.');
    }

    const uniqueNames = new Map();
    data.elements.forEach(element => {
      const name = element.tags && element.tags.name;
      if (typeof name !== 'string' || !name.trim()) return;
      const trimmedName = name.trim();
      const key = normalizePlaceName(trimmedName);
      if (key && !uniqueNames.has(key)) uniqueNames.set(key, trimmedName);
    });
    const names = Array.from(uniqueNames.values());
    names.sort((a, b) => a.localeCompare(b, 'pt-BR', { sensitivity: 'base' }));
    writeNeighborhoodCache(municipality, names);
    return names;
  }

  async function populateMunicipalityFilter() {
    const select = document.getElementById('mapMunicipalityFilter') || document.getElementById('filterMunicipality');
    if (!select) return false;

    const status = document.getElementById('mapMunicipalityFilterStatus') ||
      document.getElementById('filterMunicipalityStatus');
    if (status) status.textContent = 'Carregando municípios do IBGE...';
    select.disabled = true;

    try {
      const municipalities = await getMunicipalities();
      const savedState = getFilterState();
      const savedMunicipality = municipalities.includes(savedState.municipality)
        ? savedState.municipality
        : ALL_MUNICIPALITIES;
      if (savedMunicipality !== savedState.municipality) {
        saveFilterState({ municipality: savedMunicipality, bairro: ALL_NEIGHBORHOODS });
      }

      while (select.firstChild) select.removeChild(select.firstChild);

      const allOption = document.createElement('option');
      allOption.value = ALL_MUNICIPALITIES;
      allOption.textContent = ALL_MUNICIPALITIES;
      select.appendChild(allOption);

      municipalities
        .forEach(name => {
          const option = document.createElement('option');
          option.value = name;
          option.textContent = name;
          select.appendChild(option);
        });

      select.value = savedMunicipality;
      select.disabled = false;
      if (status) status.textContent = '';

      if (!select.dataset.neighborhoodChangeBound) {
        select.addEventListener('change', () => {
          const municipality = select.value || ALL_MUNICIPALITIES;
          saveFilterState({ municipality, bairro: ALL_NEIGHBORHOODS });
          populateNeighborhoodsForMunicipality(municipality, false);
        });
        select.dataset.neighborhoodChangeBound = 'true';
      }

      await populateNeighborhoodsForMunicipality(savedMunicipality, true);
      return true;
    } catch (error) {
      console.error('Não foi possível carregar os municípios do IBGE:', error);
      saveFilterState({ municipality: ALL_MUNICIPALITIES, bairro: ALL_NEIGHBORHOODS });
      select.disabled = false;
      if (status) status.textContent = 'Não foi possível carregar os municípios. Verifique a conexão e recarregue a página.';
      return false;
    }
  }

  async function populateNeighborhoodsForMunicipality(municipality, preserveSelection) {
    const select = document.getElementById('mapBairroFilter') || document.getElementById('filterBairro');
    if (!select) return false;

    const status = document.getElementById('mapNeighborhoodFilterStatus') ||
      document.getElementById('filterNeighborhoodStatus');
    const requestId = ++neighborhoodRequestId;
    if (neighborhoodRequestController) neighborhoodRequestController.abort();
    neighborhoodRequestController = null;

    while (select.firstChild) select.removeChild(select.firstChild);

    const allOption = document.createElement('option');
    allOption.value = ALL_NEIGHBORHOODS;
    allOption.textContent = ALL_NEIGHBORHOODS;
    select.appendChild(allOption);

    if (municipality === ALL_MUNICIPALITIES) {
      select.disabled = true;
      if (status) status.textContent = 'Selecione um município para carregar os bairros do OpenStreetMap.';
      if (getFilterState().bairro !== ALL_NEIGHBORHOODS) {
        saveFilterState({ bairro: ALL_NEIGHBORHOODS });
      }
      return true;
    }

    select.disabled = true;
    if (status) status.textContent = `Buscando bairros de ${municipality} no OpenStreetMap...`;
    const controller = new AbortController();
    neighborhoodRequestController = controller;
    const timeout = setTimeout(() => controller.abort(), 50000);

    try {
      const names = await fetchNeighborhoods(municipality, controller.signal);
      if (requestId !== neighborhoodRequestId) return false;

      if (names.length) {
        const group = document.createElement('optgroup');
        group.label = municipality;
        names.forEach(name => {
          const option = document.createElement('option');
          option.value = name;
          option.textContent = name;
          group.appendChild(option);
        });
        select.appendChild(group);
      }

      const savedNeighborhood = preserveSelection ? getFilterState().bairro : ALL_NEIGHBORHOODS;
      const availableNames = new Set(names);
      select.value = availableNames.has(savedNeighborhood) ? savedNeighborhood : ALL_NEIGHBORHOODS;
      if (select.value !== savedNeighborhood) saveFilterState({ bairro: ALL_NEIGHBORHOODS });
      select.disabled = !names.length;
      if (status) {
        status.textContent = names.length
          ? `${names.length} bairros/localidades encontrados no OpenStreetMap.`
          : `O OpenStreetMap não encontrou bairros mapeados para ${municipality}.`;
      }
      return true;
    } catch (error) {
      if (requestId !== neighborhoodRequestId) return false;
      console.error(`Não foi possível carregar bairros de ${municipality} no OpenStreetMap:`, error);
      select.disabled = true;
      if (status) status.textContent = `Não foi possível consultar os bairros de ${municipality} no OpenStreetMap. Verifique a conexão e tente novamente.`;
      return false;
    } finally {
      clearTimeout(timeout);
      if (requestId === neighborhoodRequestId) neighborhoodRequestController = null;
    }
  }

  function applyFilters() {
    const categoryEl = document.getElementById('mapCategoryFilter') || document.getElementById('filterCategory');
    const statusEl = document.getElementById('mapStatusFilter') || document.getElementById('filterStatus');
    const municipalityEl = document.getElementById('mapMunicipalityFilter') || document.getElementById('filterMunicipality');
    const bairroEl = document.getElementById('mapBairroFilter') || document.getElementById('filterBairro');
  
    const state = saveFilterState({
      category: normalizeCategoryFilter(categoryEl ? categoryEl.value : 'Todas'),
      status: statusEl ? statusEl.value : 'Todos',
      municipality: municipalityEl ? municipalityEl.value : 'Todos os municípios',
      bairro: bairroEl ? bairroEl.value : 'Todos os bairros'
    });
  
    applyFilterStateToInputs(state);
  
    if (typeof window.applyMapFilters === 'function') {
    window.applyMapFilters(state);
    toast('Filtros aplicados.');
    return;
  }
  
    if (document.getElementById('realMap')) {
      show('map');
    }
  
    toast('Filtros aplicados.');
  }

  function filterChip(el) {
    const filterName = el.textContent.replace(/^[^\wÀ-ÿ]+|[^\wÀ-ÿ]+$/g, '').trim();
    const category = filterName === 'Todos' ? 'Todas' : filterName;
  
    document.querySelectorAll('.chip').forEach(x => x.classList.remove('on'));
    el.classList.add('on');
  
    saveFilterState({ category });
    const select = document.getElementById('mapCategoryFilter');
    if (select) select.value = category === 'Todas' ? 'Todas' : category;
  
    if (typeof window.applyMapFilters === 'function') {
    window.applyMapFilters(getFilterState());
  }
  
    toast(`Filtro "${el.textContent.trim()}" aplicado na view.`);
  }

  Object.assign(window, {applyFilters, filterChip, populateMunicipalityFilter});

})();
