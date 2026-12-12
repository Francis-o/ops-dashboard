import { lazy, Suspense, useEffect, useState } from 'react';
import Header from './components/Header';
import ServiceList from './components/ServiceList';
import { fetchServices } from './api/client';

const ReportPanel = lazy(() => import('./components/ReportPanel'));

export default function App() {
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);

  useEffect(() => {
    fetchServices().then(setData).catch((e) => setError(e.message));
  }, []);

  return (
    <div className="app">
      <Header env={import.meta.env.VITE_APP_ENV} source={data?.env} />
      {error && <p className="error">Could not load services: {error}</p>}
      {!data && !error && <p>Loading…</p>}
      {data && <ServiceList services={data.services} />}
      <Suspense fallback={<p>Loading report…</p>}>
        <ReportPanel services={data?.services ?? []} />
      </Suspense>
    </div>
  );
}
