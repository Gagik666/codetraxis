interface IGraphIconProps {
  color?: string;
  size?: number | string;
}

export const GraphIcon = ({ color = "#fff", size = 22 }: IGraphIconProps) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 24 24"
    fill="none"
    xmlns="http://www.w3.org/2000/svg"
  >
    <path
      d="M7.5 7.5L16.5 11.5M7.5 16.5L16.5 12.5"
      stroke={color}
      strokeWidth="1.5"
      strokeLinecap="round"
    />
    <circle cx="5.5" cy="6.5" r="2.5" stroke={color} strokeWidth="1.5" />
    <circle cx="5.5" cy="17.5" r="2.5" stroke={color} strokeWidth="1.5" />
    <circle cx="18.5" cy="12" r="2.5" stroke={color} strokeWidth="1.5" />
  </svg>
);
