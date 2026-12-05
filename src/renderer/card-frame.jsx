import React from 'react';

export function CardFrame({ children, title, grip, actions, collapsed, capsule, overlays, headerProps, framed = Boolean(title), ...props }) {
  return <div {...props}>
    {title && !collapsed && <header className="coreader-card-head" {...headerProps}>
      <h3>{title}</h3>
      {grip}
      {actions}
    </header>}
    {collapsed && capsule}
    {framed ? <div className="coreader-card-body" hidden={collapsed} inert={collapsed}>{children}</div> : children}
    {overlays}
  </div>;
}
