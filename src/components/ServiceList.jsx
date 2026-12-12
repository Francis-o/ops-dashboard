import ServiceCard from './ServiceCard';

export default function ServiceList({ services }) {
  return (
    <section className="service-list">
      {services.map((s) => (
        <ServiceCard key={s.id} service={s} />
      ))}
    </section>
  );
}
