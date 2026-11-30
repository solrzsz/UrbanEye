onAppReady(async () => {
  await populateMunicipalityFilter();
  applyFilterStateToInputs(getFilterState());
});
